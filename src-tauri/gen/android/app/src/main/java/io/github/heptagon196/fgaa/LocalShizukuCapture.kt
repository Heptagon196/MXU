package io.github.heptagon196.fgaa

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import app.tauri.plugin.JSObject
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
    private val knownGamePackages: Set<String> = io.github.fate_grand_automata.scripts.enums.GameServers.packageNames.keys,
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
 * Exclusive default-display Shizuku capture/input producer feeding [NativeFrameBridge].
 * - Zero MediaProjection consent dialogs, zero AccessibilityService dependency.
 * - Survives portrait -> landscape rotations by rebuilding geometry & session cleanly while
 *   strictly canceling held touches and stopping any mid-flight task.
 * - Adaptive polling: 100ms while a task/detection/preview is active; lightweight 1000ms status
 *   heartbeat (0 screencap work) when idle on Tier 2/3.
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
    @Volatile private var previewUntilMonoMs = 0L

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

    fun latestFrame(): LocalCaptureService.Frame {
        previewUntilMonoMs = SystemClock.elapsedRealtime() + 5_000L
        return latestFrameSnapshot ?: error("No local Shizuku frame available")
    }

    /**
     * Called on the overlay launcher worker thread before starting a preset or current-page detection.
     * Ensures any portrait -> landscape rotation is reflected in a freshly published frame and wakes
     * the adaptive pump to active cadence.
     */
    fun prepareForOverlayLaunch() {
        previewUntilMonoMs = SystemClock.elapsedRealtime() + 5_000L
        val current = producer ?: return
        runCatching {
            val snap = LocalShizukuSession.status()
            val obsW = snap.optInt("width", current.key.width)
            val obsH = snap.optInt("height", current.key.height)
            val obsRot = snap.optInt("rotation", current.key.orientation)
            val frame = LocalShizukuSession.frame(current.generation)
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
            ++revision
        }

        val serviceToken = synchronized(lock) { ++serviceTokenCounter }
        try {
            LocalShizukuSessionService.start(ctx, serviceToken)
            LocalShizukuSession.connectAndWait(ctx)
            val startedStatus = LocalShizukuSession.startCapture(preferredTier)
            val generation = startedStatus.getLong("generation")
            val firstFrame = LocalShizukuSession.frame(generation)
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

    private fun startFramePump(owner: Producer) {
        Thread({
            try {
                while (producer === owner) {
                    val nowMono = SystemClock.elapsedRealtime()
                    val highCadence = owner.tier == LocalShizukuCaptureTier.MIRROR_SURFACE ||
                        NativeFgaBridge.isRunning() ||
                        RunControlsCoordinator.isDetecting() ||
                        nowMono < previewUntilMonoMs
                    Thread.sleep(if (highCadence) 100L else 1000L)
                    if (producer !== owner) break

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
                        synchronized(lock) {
                            if (producer === owner) {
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
        val fg = snapshot.optString("foregroundPkg", "")
        screenInteractive = interactive
        screenLocked = locked
        foregroundPkg = fg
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
