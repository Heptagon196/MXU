package io.github.heptagon196.fgaa

import android.app.AppOpsManager
import android.app.KeyguardManager
import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Shizuku-owned UserService dedicated strictly to the default display (displayId = 0).
 * Physically isolated from [VirtualDisplayService] so independent-display invariants remain intact.
 */
class LocalShizukuService(private val context: Context) : ILocalShizukuService.Stub() {
    private val ownerUid = context.applicationInfo.uid
    private val ownerPackage = context.packageName
    private var owner: IBinder? = null
    private var death: IBinder.DeathRecipient? = null
    private val worker = HandlerThread("FGAA local shizuku").apply { start() }
    private val workerHandler = Handler(worker.looper)
    private val captureThread = HandlerThread("FGAA local shizuku capture").apply { start() }
    private val captureHandler = Handler(captureThread.looper)

    private var active = false
    private var generation = 0L
    private var preferredTier = 0
    private var width = 0
    private var height = 0
    private var densityDpi = 320
    private var rotation = 0
    private var grabberNeedsRebuild = false
    private val frames = AtomicLong(0)
    private var latest: VirtualFrame? = null
    private var lastFrameAtMs = 0L
    private var lastFrameWallMs = 0L
    private var lastError = ""
    private var secureBlocked = false

    private val writers = mutableSetOf<VirtualFrameTransfer>()
    private var input: VirtualInput? = null
    private val geometryGuard = CaptureGeometryGuard()
    /**
     * Dedicated lock serializing all blocking [grabber] operations (`start`, `captureFrame`, `release`).
     * Strict lock order: ALWAYS acquire [captureLock] BEFORE `synchronized(this)`.
     * [touch] NEVER acquires [captureLock], so 250-450ms screencaps can never block touch injection.
     */
    private val captureLock = Any()
    @Volatile private var lastScreenCheckMonoMs = 0L
    @Volatile private var cachedScreenInteractive = true
    @Volatile private var cachedScreenLocked = false
    private val displayManager: DisplayManager? by lazy {
        context.getSystemService(DisplayManager::class.java)
    }

    private val grabber = DefaultDisplayGrabber(context, captureHandler) { pushed ->
        onPushFrame(pushed)
    }

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            if (displayId != Display.DEFAULT_DISPLAY) return
            val expectedGen = synchronized(this@LocalShizukuService) {
                if (!active) return@synchronized null
                if (detectGeometryChangeLocked() || grabberNeedsRebuild) generation else null
            } ?: return
            rebuildGrabberIfNeeded(expectedGen)
        }
    }

    init {
        workerHandler.postDelayed({
            val shouldExit = synchronized(captureLock) {
                synchronized(this) {
                    if (owner == null) {
                        releaseStateLocked()
                        true
                    } else {
                        false
                    }
                }.also { exiting ->
                    if (exiting) runCatching { grabber.release() }
                }
            }
            if (shouldExit) {
                captureThread.quitSafely()
                worker.quitSafely()
                System.exit(0)
            }
        }, 15_000)
    }

    private fun checkCaller(requireLease: Boolean = true) {
        check(Binder.getCallingUid() == ownerUid) { "Local Shizuku caller UID mismatch" }
        if (requireLease) check(owner?.isBinderAlive == true) { "Local Shizuku owner disconnected" }
    }

    override fun attach(token: IBinder): String {
        checkCaller(requireLease = false)
        synchronized(this) {
            check(owner == null || owner == token) { "Local Shizuku service already leased" }
            if (owner == null) {
                val listener = IBinder.DeathRecipient {
                    val died = synchronized(captureLock) {
                        synchronized(this) {
                            if (owner == token) {
                                releaseStateLocked()
                                true
                            } else {
                                false
                            }
                        }.also { matched ->
                            if (matched) runCatching { grabber.release() }
                        }
                    }
                    if (died) {
                        captureThread.quitSafely()
                        worker.quitSafely()
                        System.exit(0)
                    }
                }
                token.linkToDeath(listener, 0)
                owner = token
                death = listener
            }
        }
        return buildStatusJson()
    }

    override fun startCapture(requestedTier: Int): String {
        checkCaller()
        require(requestedTier in 0..3) { "Unsupported capture tier: $requestedTier" }
        val identity = Binder.clearCallingIdentity()
        try {
            synchronized(captureLock) {
                val metrics = readDefaultDisplayGeometry()
                val newGen = synchronized(this) {
                    releaseStateLocked()
                    check(generation < Long.MAX_VALUE) { "Local Shizuku generation exhausted" }
                    generation++
                    preferredTier = requestedTier
                    lastError = ""
                    secureBlocked = false
                    width = metrics.width
                    height = metrics.height
                    densityDpi = metrics.densityDpi
                    rotation = metrics.rotation
                    frames.set(0)
                    lastFrameAtMs = 0L
                    lastFrameWallMs = 0L
                    generation
                }
                runCatching { grabber.release() }

                val startElapsed = SystemClock.elapsedRealtime()
                val activated = grabber.start(requestedTier, metrics.width, metrics.height, metrics.densityDpi, metrics.rotation)
                val activateMs = SystemClock.elapsedRealtime() - startElapsed
                android.util.Log.i(
                    "FGAA",
                    "LocalShizukuService started tier=${activated.tier.name} size=${metrics.width}x${metrics.height} rot=${metrics.rotation} activateMs=$activateMs fallbacks=${activated.fallbackReasons}",
                )
                synchronized(this) {
                    if (generation == newGen) {
                        grabberNeedsRebuild = false
                        active = true
                        geometryGuard.startSession(ControllerSessionKey(generation.toInt(), 0, width, height, rotation))
                        commitFrameLocked(activated.firstFrame)
                        runCatching { displayManager?.registerDisplayListener(displayListener, workerHandler) }
                    }
                }
            }
            return buildStatusJson()
        } catch (secure: SecureSurfaceException) {
            synchronized(captureLock) {
                synchronized(this) {
                    lastError = secure.message ?: "FLAG_SECURE protected content"
                    secureBlocked = true
                    releaseStateLocked()
                }
                runCatching { grabber.release() }
            }
            throw secure
        } catch (error: Exception) {
            synchronized(captureLock) {
                synchronized(this) {
                    lastError = error.message ?: "Unable to start local Shizuku capture"
                    releaseStateLocked()
                }
                runCatching { grabber.release() }
            }
            throw error
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    override fun stopCapture(expectedGeneration: Long): String {
        checkCaller()
        synchronized(captureLock) {
            val shouldRelease = synchronized(this) {
                if (expectedGeneration == generation || expectedGeneration <= 0L) {
                    lastError = ""
                    secureBlocked = false
                    releaseStateLocked()
                    true
                } else {
                    false
                }
            }
            if (shouldRelease) {
                runCatching { grabber.release() }
            }
        }
        return buildStatusJson()
    }

    override fun status(): String {
        checkCaller()
        val identity = Binder.clearCallingIdentity()
        try {
            synchronized(this) {
                if (active) {
                    detectGeometryChangeLocked()
                }
            }
            return buildStatusJson()
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    override fun frame(expectedGeneration: Long): ParcelFileDescriptor {
        checkCaller()
        val identity = Binder.clearCallingIdentity()
        try {
            val fastTransfer = synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                detectGeometryChangeLocked()
                val now = SystemClock.elapsedRealtime()
                val needsWork = grabberNeedsRebuild ||
                    latest == null ||
                    (!grabber.isEventDriven && (now - lastFrameAtMs) >= 60L)
                if (!needsWork) {
                    createFrameTransferLocked(expectedGeneration)
                } else {
                    null
                }
            }
            if (fastTransfer != null) {
                return fastTransfer
            }

            // Perform blocking rebuild / screencap under captureLock WITHOUT holding synchronized(this),
            // so concurrent touch() calls never stall waiting for captureFrame().
            synchronized(captureLock) {
                val plan = synchronized(this) {
                    check(active && expectedGeneration == generation) {
                        lastError.ifEmpty { "Local Shizuku capture session changed" }
                    }
                    detectGeometryChangeLocked()
                    val now = SystemClock.elapsedRealtime()
                    val shouldRebuild = grabberNeedsRebuild
                    val shouldGrab = !shouldRebuild &&
                        (latest == null || (!grabber.isEventDriven && (now - lastFrameAtMs) >= 60L))
                    FrameWorkPlan(
                        shouldRebuild = shouldRebuild,
                        shouldGrab = shouldGrab,
                        preferredTier = preferredTier,
                        width = width,
                        height = height,
                        densityDpi = densityDpi,
                        rotation = rotation,
                    )
                }

                if (plan.shouldRebuild) {
                    try {
                        val rebuildStart = SystemClock.elapsedRealtime()
                        val activated = grabber.start(plan.preferredTier, plan.width, plan.height, plan.densityDpi, plan.rotation)
                        val rebuildMs = SystemClock.elapsedRealtime() - rebuildStart
                        android.util.Log.i(
                            "FGAA",
                            "LocalShizukuService rebuilt after rotation tier=${activated.tier.name} size=${plan.width}x${plan.height} rot=${plan.rotation} rebuildMs=$rebuildMs fallbacks=${activated.fallbackReasons}",
                        )
                        synchronized(this) {
                            if (active && generation == expectedGeneration &&
                                width == plan.width && height == plan.height && rotation == plan.rotation
                            ) {
                                grabberNeedsRebuild = false
                                secureBlocked = false
                                lastError = ""
                                commitFrameLocked(activated.firstFrame)
                            }
                        }
                    } catch (secure: SecureSurfaceException) {
                        synchronized(this) {
                            if (generation == expectedGeneration) {
                                latest = null
                                secureBlocked = true
                                lastError = secure.message ?: "FLAG_SECURE protected screen"
                            }
                        }
                        throw secure
                    } catch (error: Exception) {
                        synchronized(this) {
                            if (generation == expectedGeneration) {
                                lastError = error.message ?: "Failed to rebuild capture after rotation"
                            }
                        }
                        throw error
                    }
                } else if (plan.shouldGrab) {
                    try {
                        val grabbed = grabber.captureFrame(plan.width, plan.height)
                        synchronized(this) {
                            if (active && generation == expectedGeneration &&
                                width == plan.width && height == plan.height && rotation == plan.rotation
                            ) {
                                secureBlocked = false
                                lastError = ""
                                commitFrameLocked(grabbed)
                            }
                        }
                    } catch (secure: SecureSurfaceException) {
                        synchronized(this) {
                            if (generation == expectedGeneration) {
                                // Never disguise an expired stale frame as current screen when FLAG_SECURE is visible.
                                latest = null
                                secureBlocked = true
                                lastError = secure.message ?: "FLAG_SECURE protected screen"
                            }
                        }
                        throw secure
                    }
                }
            }

            return synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                createFrameTransferLocked(expectedGeneration)
            }
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    private data class FrameWorkPlan(
        val shouldRebuild: Boolean,
        val shouldGrab: Boolean,
        val preferredTier: Int,
        val width: Int,
        val height: Int,
        val densityDpi: Int,
        val rotation: Int,
    )

    private fun createFrameTransferLocked(expectedGeneration: Long): ParcelFileDescriptor {
        val snapshot = checkNotNull(latest) { lastError.ifEmpty { "Local Shizuku has no frame yet" } }
        check(snapshot.generation == expectedGeneration) { "Local Shizuku frame belongs to an expired session" }
        check(writers.size < 2) { "Too many pending local Shizuku frames" }
        val transfer = VirtualFrameTransfer(snapshot, workerHandler) { completed ->
            synchronized(this) { writers.remove(completed) }
        }
        writers.add(transfer)
        transfer.start()
        return transfer.input
    }

    override fun touch(
        expectedGeneration: Long,
        method: Int,
        contact: Int,
        x: Int,
        y: Int,
        requestWidth: Int,
        requestHeight: Int,
    ): String {
        checkCaller()
        val identity = Binder.clearCallingIdentity()
        try {
            val nowMono = SystemClock.elapsedRealtime()
            // Perform live PowerManager/KeyguardManager IPC on DOWN (method 6) or if cache is >400ms stale;
            // during an active swipe (MOVE/UP), reuse fresh cached state so per-move latency stays ~1-2ms.
            val needsLiveScreenCheck = method == 6 || (nowMono - lastScreenCheckMonoMs) >= TOUCH_SCREEN_CHECK_CACHE_MS
            val interactive: Boolean
            val locked: Boolean
            if (needsLiveScreenCheck) {
                interactive = readScreenInteractive()
                locked = readKeyguardLocked()
                cachedScreenInteractive = interactive
                cachedScreenLocked = locked
                lastScreenCheckMonoMs = nowMono
            } else {
                interactive = cachedScreenInteractive
                locked = cachedScreenLocked
            }

            val remainingContacts = synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                if (!interactive || locked) {
                    cancelActiveTouchesLocked()
                    error("SCREEN_LOCKED: Display is off or locked; refusing touch injection")
                }
                if (method == 6 && detectGeometryChangeLocked()) {
                    error("Display geometry or orientation changed; touch cancelled")
                }
                if (requestWidth != width || requestHeight != height) {
                    cancelActiveTouchesLocked()
                    error("Display dimensions changed; touch cancelled")
                }
                val validation = geometryGuard.validateInput(
                    captureSession = expectedGeneration.toInt(),
                    displayId = 0,
                    width = requestWidth,
                    height = requestHeight,
                    orientation = rotation,
                )
                if (validation is GeometryValidation.Rejected) {
                    cancelActiveTouchesLocked()
                    error(validation.reason)
                }
                val args = LocalTouchArgs().apply {
                    displayId = 0
                    width = requestWidth
                    height = requestHeight
                    this.method = method
                    this.contact = contact
                    this.x = x
                    this.y = y
                }
                val controller = input ?: VirtualInput(
                    context = context,
                    displayId = 0,
                    width = width,
                    height = height,
                    allowDefaultDisplay = true,
                ).also { input = it }
                controller.touch(args)
                geometryGuard.updateTouchState(0, controller.contacts, 0)
                controller.contacts
            }
            // Return lightweight response (LocalShizukuCapture only consumes `contacts`),
            // avoiding 20-30ms inspectRunningTasks() IPC on every touch_move.
            return JSONObject().put("contacts", remainingContacts).toString()
        } catch (failure: ReflectiveOperationException) {
            throw IllegalStateException("Local Shizuku input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } catch (failure: LinkageError) {
            throw IllegalStateException("Local Shizuku input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    override fun cancelTouches(expectedGeneration: Long): String {
        checkCaller()
        synchronized(this) {
            if (expectedGeneration == generation || expectedGeneration <= 0L) {
                cancelActiveTouchesLocked()
                geometryGuard.updateTouchState(0, input?.contacts ?: 0, 0)
            }
        }
        return buildStatusJson()
    }

    /**
     * Grants SYSTEM_ALERT_WINDOW strictly to [ownerPackage] (derived from service Context, never caller input).
     * Client MUST still verify with `Settings.canDrawOverlays(context)` and fall back to system settings if ROM blocks it.
     */
    @Synchronized override fun grantOwnOverlayPermission(): String {
        checkCaller()
        val identity = Binder.clearCallingIdentity()
        var errorMessage = ""
        var appOpsSucceeded = false
        try {
            val targetPkg = ownerPackage
            val targetUid = ownerUid
            require(targetPkg.isNotBlank() && targetUid > 0) { "Invalid owner package identity" }

            // Attempt 1: AppOpsManager.setMode(OP_SYSTEM_ALERT_WINDOW, uid, packageName, MODE_ALLOWED)
            appOpsSucceeded = runCatching {
                val appOps = context.getSystemService(AppOpsManager::class.java)
                    ?: error("AppOpsManager unavailable")
                val setMode = AppOpsManager::class.java.getMethod(
                    "setMode",
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    String::class.java,
                    Int::class.javaPrimitiveType,
                )
                // OP_SYSTEM_ALERT_WINDOW = 24, AppOpsManager.MODE_ALLOWED = 0
                setMode.invoke(appOps, 24, targetUid, targetPkg, AppOpsManager.MODE_ALLOWED)
                true
            }.getOrDefault(false)

            // Attempt 2: `cmd appops set --uid <ownerPackage> SYSTEM_ALERT_WINDOW allow`
            if (!appOpsSucceeded) {
                val process = ProcessBuilder(
                    "cmd", "appops", "set", "--uid", targetPkg, "SYSTEM_ALERT_WINDOW", "allow",
                ).redirectErrorStream(true).start()
                val output = runCatching {
                    process.inputStream.bufferedReader().readText().trim()
                }.getOrDefault("")
                val done = process.waitFor(5, TimeUnit.SECONDS)
                if (done && process.exitValue() == 0) {
                    appOpsSucceeded = true
                } else {
                    if (!done) process.destroyForcibly()
                    errorMessage = output.ifEmpty { "Unable to grant SYSTEM_ALERT_WINDOW via Shizuku" }
                }
            }
        } catch (error: Exception) {
            errorMessage = error.message ?: "Unable to grant SYSTEM_ALERT_WINDOW via Shizuku"
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
        return JSONObject()
            .put("attempted", true)
            .put("package", ownerPackage)
            .put("appOpsApplied", appOpsSucceeded)
            .put("error", errorMessage)
            .toString()
    }

    override fun destroy() {
        val caller = Binder.getCallingUid()
        check(caller == ownerUid || caller == 0 || caller == 2000) { "Unauthorized service shutdown" }
        synchronized(captureLock) {
            synchronized(this) {
                releaseStateLocked()
                death?.let { owner?.unlinkToDeath(it, 0) }
                owner = null
                death = null
            }
            runCatching { grabber.release() }
        }
        captureThread.quitSafely()
        worker.quitSafely()
        System.exit(0)
    }

    private fun onPushFrame(pushed: GrabbedFrame) {
        val rebuildGen = synchronized(this) {
            if (!active) return
            if (pushed.width != width || pushed.height != height) {
                detectGeometryChangeLocked()
                generation
            } else {
                secureBlocked = false
                commitFrameLocked(pushed)
                null
            }
        }
        if (rebuildGen != null) {
            workerHandler.post { rebuildGrabberIfNeeded(rebuildGen) }
        }
    }

    private fun commitFrameLocked(grabbed: GrabbedFrame) {
        val seq = frames.incrementAndGet()
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val key = ControllerSessionKey(generation.toInt(), 0, grabbed.width, grabbed.height, rotation)
        geometryGuard.onFrameCaptured(key, geometryGuard.geometryEpoch, seq, nowMono)
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        latest = VirtualFrame(generation, seq, grabbed.width, grabbed.height, grabbed.bgr)
    }

    private data class DisplayGeometry(val width: Int, val height: Int, val densityDpi: Int, val rotation: Int)

    @Suppress("DEPRECATION")
    private fun readDefaultDisplayGeometry(): DisplayGeometry {
        val display = displayManager?.getDisplay(Display.DEFAULT_DISPLAY)
            ?: error("Default display unavailable")
        val metrics = DisplayMetrics()
        display.getRealMetrics(metrics)
        return DisplayGeometry(
            width = metrics.widthPixels,
            height = metrics.heightPixels,
            densityDpi = metrics.densityDpi,
            rotation = display.rotation,
        )
    }

    private fun detectGeometryChangeLocked(): Boolean {
        val current = runCatching { readDefaultDisplayGeometry() }.getOrNull() ?: return false
        val geometryChanged = current.width != width || current.height != height || current.rotation != rotation
        if (!geometryChanged) {
            return false
        }
        cancelActiveTouchesLocked()
        input = null
        latest = null
        lastFrameAtMs = 0L
        lastFrameWallMs = 0L
        writers.toList().forEach { it.cancel("Default display geometry changed") }
        writers.clear()

        width = current.width
        height = current.height
        densityDpi = current.densityDpi
        rotation = current.rotation
        grabberNeedsRebuild = true

        geometryGuard.onGeometryChanged(ControllerSessionKey(generation.toInt(), 0, width, height, rotation))
        return true
    }

    private fun rebuildGrabberIfNeeded(expectedGeneration: Long) {
        val identity = Binder.clearCallingIdentity()
        try {
            synchronized(captureLock) {
                val plan = synchronized(this) {
                    if (!active || generation != expectedGeneration || !grabberNeedsRebuild) return
                    FrameWorkPlan(
                        shouldRebuild = true,
                        shouldGrab = false,
                        preferredTier = preferredTier,
                        width = width,
                        height = height,
                        densityDpi = densityDpi,
                        rotation = rotation,
                    )
                }
                try {
                    val rebuildStart = SystemClock.elapsedRealtime()
                    val activated = grabber.start(plan.preferredTier, plan.width, plan.height, plan.densityDpi, plan.rotation)
                    val rebuildMs = SystemClock.elapsedRealtime() - rebuildStart
                    android.util.Log.i(
                        "FGAA",
                        "LocalShizukuService rebuilt after rotation tier=${activated.tier.name} size=${plan.width}x${plan.height} rot=${plan.rotation} rebuildMs=$rebuildMs fallbacks=${activated.fallbackReasons}",
                    )
                    synchronized(this) {
                        if (active && generation == expectedGeneration &&
                            width == plan.width && height == plan.height && rotation == plan.rotation
                        ) {
                            grabberNeedsRebuild = false
                            secureBlocked = false
                            lastError = ""
                            commitFrameLocked(activated.firstFrame)
                        }
                    }
                } catch (secure: SecureSurfaceException) {
                    synchronized(this) {
                        if (generation == expectedGeneration) {
                            secureBlocked = true
                            lastError = secure.message ?: "FLAG_SECURE protected screen"
                        }
                    }
                } catch (error: Exception) {
                    synchronized(this) {
                        if (generation == expectedGeneration) {
                            lastError = error.message ?: "Failed to rebuild capture after rotation"
                        }
                    }
                }
            }
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    private fun cancelActiveTouchesLocked() {
        val identity = Binder.clearCallingIdentity()
        try {
            when (input?.cancel()) {
                VirtualTouchCancelOutcome.LIFTED_FALLBACK -> {
                    android.util.Log.i(
                        "FGAA",
                        "Local Shizuku active touches released via ACTION_UP fallback",
                    )
                }
                VirtualTouchCancelOutcome.ALREADY_ENDED -> {
                    android.util.Log.d(
                        "FGAA",
                        "Local Shizuku touch stream already ended on display 0; cleared tracked contacts",
                    )
                }
                else -> Unit
            }
        } catch (failure: Exception) {
            android.util.Log.w("FGAA", "Local Shizuku touch cancellation failed", failure)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    private fun readScreenInteractive(): Boolean =
        runCatching { context.getSystemService(PowerManager::class.java)?.isInteractive ?: true }
            .getOrDefault(true)

    private fun readKeyguardLocked(): Boolean =
        runCatching { context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked ?: false }
            .getOrDefault(false)

    private fun readTopForegroundPackage(): String = runCatching {
        val tasks = VirtualGameLauncher.inspectRunningTasks(context)
        OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(tasks)
    }.getOrDefault("")

    /**
     * Queries PowerManager / KeyguardManager / ActivityTaskManager OUTSIDE `synchronized(this)` so
     * status heartbeats never block concurrent [touch] calls.
     */
    private fun buildStatusJson(): String {
        val identity = Binder.clearCallingIdentity()
        try {
            val isActiveSnapshot = synchronized(this) { active }
            val interactive = readScreenInteractive()
            val locked = readKeyguardLocked()
            val fgPkg = if (isActiveSnapshot) readTopForegroundPackage() else ""
            cachedScreenInteractive = interactive
            cachedScreenLocked = locked
            lastScreenCheckMonoMs = SystemClock.elapsedRealtime()
            return synchronized(this) {
                JSONObject()
                    .put("protocol", 1)
                    .put("uid", Process.myUid())
                    .put("pid", Process.myPid())
                    .put("active", active)
                    .put("generation", generation)
                    .put("displayId", Display.DEFAULT_DISPLAY)
                    .put("tier", grabber.activeTier.name)
                    .put("tierCode", grabber.activeTier.code)
                    .put("width", width)
                    .put("height", height)
                    .put("rotation", rotation)
                    .put("geometryEpoch", geometryGuard.geometryEpoch)
                    .put("awaitingFreshFrame", geometryGuard.awaitingFreshFrame || latest == null)
                    .put("frames", frames.get())
                    .put("lastFrameAtMs", lastFrameAtMs)
                    .put("lastFrameWallMs", lastFrameWallMs)
                    .put("contacts", input?.contacts ?: 0)
                    .put("foregroundPkg", fgPkg)
                    .put("screenInteractive", interactive)
                    .put("screenLocked", locked)
                    .put("secureBlocked", secureBlocked)
                    .put("error", lastError)
                    .toString()
            }
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    /** Clears in-memory state under `synchronized(this)`; caller MUST release [grabber] under [captureLock]. */
    private fun releaseStateLocked() {
        active = false
        runCatching { displayManager?.unregisterDisplayListener(displayListener) }
        cancelActiveTouchesLocked()
        input = null
        geometryGuard.stop()
        latest = null
        writers.toList().forEach { it.cancel("Local Shizuku capture stopped") }
        writers.clear()
        width = 0
        height = 0
        rotation = 0
        grabberNeedsRebuild = false
        frames.set(0)
        lastFrameAtMs = 0L
        lastFrameWallMs = 0L
    }

    companion object {
        private const val TOUCH_SCREEN_CHECK_CACHE_MS = 400L
    }
}
