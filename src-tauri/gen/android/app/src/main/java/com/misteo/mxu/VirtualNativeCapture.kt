package com.misteo.mxu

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
    private var error = ""
    private var focusMode = ""
    private var gameTaskState = ""
    private var healthState = CaptureHealthState.DISCONNECTED
    private var recoveryAction = CaptureRecoveryAction.NONE
    private var lastFrameAtMs = 0L
    private var lastFrameWallMs = 0L
    private var frameAgeMs = -1L
    private var lastPublishedSequence = 0L
    private val geometryGuard = CaptureGeometryGuard()

    fun isDraining(): Boolean = synchronized(lock) { drainingCount > 0 }

    fun start(generation: Long): JSObject {
        val token = synchronized(lock) {
            check(producer == null && !starting && drainingCount == 0) {
                "Stop the current virtual capture before starting another"
            }
            starting = true
            error = ""
            healthState = CaptureHealthState.WAITING_FIRST_FRAME
            recoveryAction = CaptureRecoveryAction.NONE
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
                            error = message
                            classifyErrorLocked(message)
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
                    error = message
                    classifyErrorLocked(message)
                }
            }
            throw failure
        }
    }

    private fun updateDiagnosticsLocked(snapshot: JSONObject, nowMono: Long) {
        focusMode = snapshot.optString("focusMode", focusMode)
        gameTaskState = snapshot.optString("gameTaskState", gameTaskState)
        val remoteFrameAt = snapshot.optLong("lastFrameAtMs", 0L)
        lastFrameAtMs = if (remoteFrameAt > 0L) remoteFrameAt else nowMono
        val remoteWall = snapshot.optLong("lastFrameWallMs", 0L)
        lastFrameWallMs = if (remoteWall > 0L) remoteWall else System.currentTimeMillis()
        frameAgeMs = snapshot.optLong("frameAgeMs", 0L)
        healthState = runCatching {
            CaptureHealthState.valueOf(snapshot.optString("healthState"))
        }.getOrDefault(CaptureHealthState.HEALTHY_ACTIVE)
        recoveryAction = runCatching {
            CaptureRecoveryAction.valueOf(snapshot.optString("recoveryAction"))
        }.getOrDefault(CaptureRecoveryAction.NONE)
    }

    private fun classifyErrorLocked(message: String) {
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
        if (fault) ScreensaverRuntime.onErrorOrFault() else ScreensaverRuntime.onVirtualDisplayStopped()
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
            .put("focusMode", focusMode)
            .put("gameTaskState", gameTaskState)
            .put("healthState", healthState.name)
            .put("recoveryAction", recoveryAction.name)
            .put("lastFrameAtMs", lastFrameAtMs)
            .put("lastFrameWallMs", lastFrameWallMs)
            .put("frameAgeMs", frameAgeMs)
            .put("error", error)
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
        val parsedFocusMode = runCatching { VirtualDisplayFocusMode.valueOf(focusMode) }.getOrNull()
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
