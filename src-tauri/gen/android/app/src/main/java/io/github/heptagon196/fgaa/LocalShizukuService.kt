package io.github.heptagon196.fgaa

import android.app.ActivityOptions
import android.app.AppOpsManager
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Immutable foreground + power/lockscreen state observed on display 0 inside [LocalShizukuService]. */
internal data class LocalShizukuForegroundSnapshot(
    val foregroundPkg: String,
    val screenInteractive: Boolean,
    val screenLocked: Boolean,
)

/**
 * Pure JVM-testable push policy deciding when [LocalShizukuService] (running as root/shell, never
 * frozen by OEM app freezers like HyperOS greezer / ColorOS Hans / OriginOS Pem) should push a
 * synchronous Binder foreground notification to the host app process:
 * - Always pushes immediately on any foreground/interactive/lockscreen transition.
 * - While FGO (or targetPackage) is foreground & unlocked, retries with bounded backoff if the
 *   host overlay has not yet settled (`settled == false`, e.g. racing with HyperOS 3s LaunchMode
 *   freeze or display rotation), and sends a throttled sync-binder wake if the host app's frame
 *   pump stops polling (`now - lastClientPollMonoMs >= 2000ms`), thawing a frozen host process.
 * - While FGO is NOT foreground (Home / other apps / screen locked), stays completely silent after
 *   the initial hide transition so battery and normal background freezing are unaffected.
 */
internal class LocalShizukuForegroundPushPolicy(
    private val unsettledRetryIntervalMs: Long = UNSETTLED_RETRY_INTERVAL_MS,
    private val maxUnsettledRetries: Int = MAX_UNSETTLED_RETRIES,
    private val clientStaleThresholdMs: Long = CLIENT_STALE_FREEZE_THRESHOLD_MS,
    private val frozenWakeCooldownMs: Long = FROZEN_WAKE_COOLDOWN_MS,
) {
    enum class Reason {
        NONE,
        STATE_CHANGED,
        OVERLAY_UNSETTLED_RETRY,
        CLIENT_STALE_WAKE,
    }

    data class Decision(
        val shouldPush: Boolean,
        val reason: Reason,
    )

    private var lastPushed: LocalShizukuForegroundSnapshot? = null
    private var lastPushAtMonoMs: Long = 0L
    private var lastPushSettled: Boolean = false
    private var unsettledRetries: Int = 0

    @Synchronized
    fun reset() {
        lastPushed = null
        lastPushAtMonoMs = 0L
        lastPushSettled = false
        unsettledRetries = 0
    }

    @Synchronized
    fun evaluate(
        nowMonoMs: Long,
        current: LocalShizukuForegroundSnapshot,
        targetPackage: String,
        lastClientPollMonoMs: Long,
    ): Decision {
        if (lastPushed != current) {
            return Decision(shouldPush = true, reason = Reason.STATE_CHANGED)
        }
        val shouldShowFgo = current.screenInteractive &&
            !current.screenLocked &&
            OverlayVisibilityPolicy.isFgoPackage(current.foregroundPkg, targetPackage)
        if (!shouldShowFgo) {
            return Decision(shouldPush = false, reason = Reason.NONE)
        }
        val sinceLastPush = (nowMonoMs - lastPushAtMonoMs).coerceAtLeast(0L)
        if (!lastPushSettled &&
            unsettledRetries < maxUnsettledRetries &&
            sinceLastPush >= unsettledRetryIntervalMs
        ) {
            return Decision(shouldPush = true, reason = Reason.OVERLAY_UNSETTLED_RETRY)
        }
        val clientStale = lastClientPollMonoMs > 0L &&
            (nowMonoMs - lastClientPollMonoMs) >= clientStaleThresholdMs
        if (clientStale && sinceLastPush >= frozenWakeCooldownMs) {
            return Decision(shouldPush = true, reason = Reason.CLIENT_STALE_WAKE)
        }
        return Decision(shouldPush = false, reason = Reason.NONE)
    }

    @Synchronized
    fun recordPushResult(
        nowMonoMs: Long,
        pushed: LocalShizukuForegroundSnapshot,
        settled: Boolean,
    ) {
        val stateChanged = lastPushed != pushed
        lastPushed = pushed
        lastPushAtMonoMs = nowMonoMs
        lastPushSettled = settled
        unsettledRetries = when {
            settled -> 0
            stateChanged -> 0
            else -> unsettledRetries + 1
        }
    }

    companion object {
        const val UNSETTLED_RETRY_INTERVAL_MS = 800L
        const val MAX_UNSETTLED_RETRIES = 6
        const val CLIENT_STALE_FREEZE_THRESHOLD_MS = 2_000L
        const val FROZEN_WAKE_COOLDOWN_MS = 2_500L
    }
}

/**
 * Pure JVM-testable short-TTL volatile cache for [LocalShizukuService]'s default-display
 * foreground package query (`inspectRunningTasks`, ~20-30ms Binder IPC).
 * Uses an epoch counter so an invalidation occurring while a Binder query is in flight can
 * never be overwritten by the stale pre-invalidation result.
 */
internal class ForegroundPackageCache(
    private val ttlMs: Long = LocalShizukuService.FOREGROUND_PKG_CACHE_MS,
) {
    private data class Snapshot(val value: String, val updatedAtMonoMs: Long, val epoch: Long)

    private val epoch = AtomicLong(0L)
    @Volatile private var cached: Snapshot? = null

    fun getOrRefresh(nowMonoMs: Long, loader: () -> String): String {
        val currentEpoch = epoch.get()
        val snap = cached
        if (snap != null && snap.epoch == currentEpoch && nowMonoMs - snap.updatedAtMonoMs < ttlMs) {
            return snap.value
        }
        val fresh = loader()
        synchronized(this) {
            if (epoch.get() != currentEpoch) return fresh
            // A watcher callback may have populated the cache while the slow query ran.
            val newer = cached
            if (newer != null && newer !== snap && newer.updatedAtMonoMs >= nowMonoMs) return newer.value
            cached = Snapshot(fresh, nowMonoMs, currentEpoch)
        }
        return fresh
    }

    @Synchronized
    fun record(value: String, nowMonoMs: Long) {
        if ((cached?.updatedAtMonoMs ?: Long.MIN_VALUE) > nowMonoMs) return
        val currentEpoch = epoch.get()
        cached = Snapshot(value, nowMonoMs, currentEpoch)
    }

    @Synchronized
    fun invalidate() {
        epoch.incrementAndGet()
        cached = null
    }
}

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
    private var captureWidth = 0
    private var captureHeight = 0
    private var surfaceDirectActive = false
    private var mirrorSurfaceDetached = false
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
    private val transferExecutor = VirtualFrameTransfer.newTransferExecutor("FGAA local frame")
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
    @Volatile private var lastClientPollMonoMs = 0L
    @Volatile private var foregroundObserver: ILocalShizukuForegroundObserver? = null
    @Volatile private var taskStackListenerActive: Boolean = false
    @Volatile private var watchedTargetPackage: String = ""
    private val foregroundPushPolicy = LocalShizukuForegroundPushPolicy()
    private val foregroundRequests = ForegroundWatchRequests()
    private val fgWatchLock = ReentrantLock()
    private val fgWatchCondition = fgWatchLock.newCondition()
    @Volatile private var fgWatchEpoch = 0L
    private val foregroundPkgCache = ForegroundPackageCache(FOREGROUND_PKG_CACHE_MS)
    private val displayManager: DisplayManager? by lazy {
        context.getSystemService(DisplayManager::class.java)
    }

    private val spare = java.util.concurrent.atomic.AtomicReference<ByteArray?>()
    private val grabber = DefaultDisplayGrabber(context, captureHandler) { spare.getAndSet(null) }

    // Surface-direct streams directly into App's ImageReader; pipe paths pull lazily on demand.
    private fun needsCaptureLocked() = !surfaceDirectActive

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
                runCatching { transferExecutor.shutdownNow() }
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
                        runCatching { transferExecutor.shutdownNow() }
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
                val targetCapture = if (requestedTier == 3) {
                    CaptureSize(metrics.width, metrics.height)
                } else {
                    CaptureScaling.recognitionCaptureSize(metrics.width, metrics.height)
                }
                val newGen = synchronized(this) {
                    releaseStateLocked()
                    check(generation < Long.MAX_VALUE) { "Local Shizuku generation exhausted" }
                    generation++
                    preferredTier = requestedTier
                    lastError = ""
                    secureBlocked = false
                    surfaceDirectActive = false
                    mirrorSurfaceDetached = false
                    width = metrics.width
                    height = metrics.height
                    captureWidth = targetCapture.width
                    captureHeight = targetCapture.height
                    densityDpi = metrics.densityDpi
                    rotation = metrics.rotation
                    frames.set(0)
                    lastFrameAtMs = 0L
                    lastFrameWallMs = 0L
                    generation
                }
                runCatching { grabber.release() }

                val startElapsed = SystemClock.elapsedRealtime()
                val activated = grabber.start(
                    preferredTier = requestedTier,
                    captureWidth = targetCapture.width,
                    captureHeight = targetCapture.height,
                    displayWidth = metrics.width,
                    displayHeight = metrics.height,
                    densityDpi = metrics.densityDpi,
                    rotation = metrics.rotation,
                )
                val activateMs = SystemClock.elapsedRealtime() - startElapsed
                android.util.Log.i(
                    "FGAA",
                    "LocalShizukuService started tier=${activated.tier.name} display=${metrics.width}x${metrics.height} capture=${activated.firstFrame.width}x${activated.firstFrame.height} rot=${metrics.rotation} refreshRateHz=${grabber.appliedMirrorRefreshRateHz} activateMs=$activateMs fallbacks=${activated.fallbackReasons}",
                )
                synchronized(this) {
                    if (generation == newGen) {
                        grabberNeedsRebuild = false
                        active = true
                        surfaceDirectActive = false
                        mirrorSurfaceDetached = false
                        captureWidth = activated.firstFrame.width
                        captureHeight = activated.firstFrame.height
                        lastClientPollMonoMs = SystemClock.elapsedRealtime()
                        geometryGuard.startSession(ControllerSessionKey(generation.toInt(), 0, width, height, rotation))
                        commitFrameLocked(activated.firstFrame)
                        runCatching { displayManager?.registerDisplayListener(displayListener, workerHandler) }
                        startForegroundWatcherLocked(newGen)
                    }
                }
            }
            foregroundPkgCache.invalidate()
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

    override fun startCaptureWithSurface(
        requestedTier: Int,
        surface: Surface?,
        requestedCaptureWidth: Int,
        requestedCaptureHeight: Int,
    ): String {
        var surfaceAdopted = false
        try {
            checkCaller()
            require(requestedTier in 0..3) { "Unsupported capture tier: $requestedTier" }
            if (surface == null || !surface.isValid || requestedTier == 2 || requestedTier == 3) {
                return startCapture(requestedTier)
            }
            val identity = Binder.clearCallingIdentity()
            try {
                synchronized(captureLock) {
                    val metrics = readDefaultDisplayGeometry()
                    require(
                        VirtualFrame.validDimensions(requestedCaptureWidth, requestedCaptureHeight) &&
                            requestedCaptureWidth <= metrics.width &&
                            requestedCaptureHeight <= metrics.height,
                    ) {
                        "Invalid surface capture dimensions ${requestedCaptureWidth}x${requestedCaptureHeight} for display ${metrics.width}x${metrics.height}"
                    }
                    val newGen = synchronized(this) {
                        releaseStateLocked()
                        check(generation < Long.MAX_VALUE) { "Local Shizuku generation exhausted" }
                        generation++
                        preferredTier = requestedTier
                        lastError = ""
                        secureBlocked = false
                        surfaceDirectActive = false
                        mirrorSurfaceDetached = false
                        width = metrics.width
                        height = metrics.height
                        captureWidth = requestedCaptureWidth
                        captureHeight = requestedCaptureHeight
                        densityDpi = metrics.densityDpi
                        rotation = metrics.rotation
                        frames.set(0)
                        lastFrameAtMs = 0L
                        lastFrameWallMs = 0L
                        generation
                    }
                    runCatching { grabber.release() }

                    val startElapsed = SystemClock.elapsedRealtime()
                    val surfaceMirrorError = try {
                        surfaceAdopted = true
                        grabber.startExternalMirror(
                            surface = surface,
                            displayWidth = metrics.width,
                            displayHeight = metrics.height,
                            captureWidth = requestedCaptureWidth,
                            captureHeight = requestedCaptureHeight,
                            densityDpi = metrics.densityDpi,
                        )
                        null
                    } catch (secure: SecureSurfaceException) {
                        throw secure
                    } catch (error: Throwable) {
                        error
                    }

                    if (surfaceMirrorError == null) {
                        val activateMs = SystemClock.elapsedRealtime() - startElapsed
                        android.util.Log.i(
                            "FGAA",
                            "LocalShizukuService started Surface-direct mirror display=${metrics.width}x${metrics.height} capture=${requestedCaptureWidth}x${requestedCaptureHeight} rot=${metrics.rotation} refreshRateHz=${grabber.appliedMirrorRefreshRateHz} activateMs=$activateMs",
                        )
                        synchronized(this) {
                            if (generation == newGen) {
                                grabberNeedsRebuild = false
                                active = true
                                surfaceDirectActive = true
                                captureWidth = requestedCaptureWidth
                                captureHeight = requestedCaptureHeight
                                val nowMono = SystemClock.elapsedRealtime()
                                lastClientPollMonoMs = nowMono
                                lastFrameAtMs = nowMono
                                lastFrameWallMs = System.currentTimeMillis()
                                frames.set(1)
                                val key = ControllerSessionKey(generation.toInt(), 0, width, height, rotation)
                                val epoch = geometryGuard.startSession(key)
                                geometryGuard.onFrameCaptured(key, epoch, 1L, nowMono)
                                runCatching { displayManager?.registerDisplayListener(displayListener, workerHandler) }
                                startForegroundWatcherLocked(newGen)
                            }
                        }
                        foregroundPkgCache.invalidate()
                        return buildStatusJson()
                    }

                    if (requestedTier == 1) {
                        throw IllegalStateException(
                            "Tier 1 Surface-direct mirror failed: ${surfaceMirrorError.message ?: surfaceMirrorError.javaClass.simpleName}",
                            surfaceMirrorError,
                        )
                    }

                    android.util.Log.w(
                        "FGAA",
                        "Tier 1 Surface-direct mirror failed (${surfaceMirrorError.message}); falling back to Tier 2/3 pipe capture",
                        surfaceMirrorError,
                    )
                    val activated = grabber.start(
                        preferredTier = 0,
                        captureWidth = requestedCaptureWidth,
                        captureHeight = requestedCaptureHeight,
                        displayWidth = metrics.width,
                        displayHeight = metrics.height,
                        densityDpi = metrics.densityDpi,
                        rotation = metrics.rotation,
                    )
                    synchronized(this) {
                        if (generation == newGen) {
                            grabberNeedsRebuild = false
                            active = true
                            surfaceDirectActive = false
                            mirrorSurfaceDetached = false
                            captureWidth = activated.firstFrame.width
                            captureHeight = activated.firstFrame.height
                            lastClientPollMonoMs = SystemClock.elapsedRealtime()
                            geometryGuard.startSession(ControllerSessionKey(generation.toInt(), 0, width, height, rotation))
                            commitFrameLocked(activated.firstFrame)
                            runCatching { displayManager?.registerDisplayListener(displayListener, workerHandler) }
                            startForegroundWatcherLocked(newGen)
                        }
                    }
                }
                foregroundPkgCache.invalidate()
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
        } finally {
            if (!surfaceAdopted) {
                runCatching { surface?.release() }
            }
        }
    }

    override fun updateCaptureSurface(
        expectedGeneration: Long,
        surface: Surface?,
        requestedCaptureWidth: Int,
        requestedCaptureHeight: Int,
    ): String {
        var surfaceAdopted = false
        try {
            checkCaller()
            val identity = Binder.clearCallingIdentity()
            try {
                synchronized(captureLock) {
                    val metrics = readDefaultDisplayGeometry()
                    synchronized(this) {
                        check(active && expectedGeneration == generation) {
                            lastError.ifEmpty { "Local Shizuku capture session changed" }
                        }
                        cancelActiveTouchesLocked()
                        input = null
                        latest = null
                        writers.toList().forEach { it.cancel("Default display surface updated") }
                        spare.set(null)
                        writers.clear()
                        width = metrics.width
                        height = metrics.height
                        densityDpi = metrics.densityDpi
                        rotation = metrics.rotation
                    }
                    runCatching { grabber.release() }

                    val canUseSurface = surface != null && surface.isValid &&
                        VirtualFrame.validDimensions(requestedCaptureWidth, requestedCaptureHeight) &&
                        requestedCaptureWidth <= metrics.width &&
                        requestedCaptureHeight <= metrics.height

                    if (canUseSurface) {
                        val surfaceErr = try {
                            surfaceAdopted = true
                            grabber.startExternalMirror(
                                surface = surface,
                                displayWidth = metrics.width,
                                displayHeight = metrics.height,
                                captureWidth = requestedCaptureWidth,
                                captureHeight = requestedCaptureHeight,
                                densityDpi = metrics.densityDpi,
                            )
                            null
                        } catch (error: Throwable) {
                            error
                        }
                        if (surfaceErr == null) {
                            synchronized(this) {
                                if (active && generation == expectedGeneration &&
                                    width == metrics.width && height == metrics.height && rotation == metrics.rotation
                                ) {
                                    surfaceDirectActive = true
                                    mirrorSurfaceDetached = false
                                    captureWidth = requestedCaptureWidth
                                    captureHeight = requestedCaptureHeight
                                    grabberNeedsRebuild = false
                                    secureBlocked = false
                                    lastError = ""
                                    val nowMono = SystemClock.elapsedRealtime()
                                    lastFrameAtMs = nowMono
                                    lastFrameWallMs = System.currentTimeMillis()
                                    val seq = frames.incrementAndGet()
                                    val key = ControllerSessionKey(generation.toInt(), 0, width, height, rotation)
                                    val directive = geometryGuard.onGeometryChanged(key)
                                    geometryGuard.onFrameCaptured(key, directive.geometryEpoch, seq, nowMono)
                                }
                            }
                            foregroundPkgCache.invalidate()
                            return buildStatusJson()
                        }
                        android.util.Log.w(
                            "FGAA",
                            "LocalShizukuService updateCaptureSurface failed (${surfaceErr.message}); falling back to pipe",
                            surfaceErr,
                        )
                    }

                    // Fallback to pipe grabber after rotation.
                    val targetCapture = CaptureScaling.recognitionCaptureSize(metrics.width, metrics.height)
                    val activated = grabber.start(
                        preferredTier = if (preferredTier == 1) 1 else preferredTier,
                        captureWidth = targetCapture.width,
                        captureHeight = targetCapture.height,
                        displayWidth = metrics.width,
                        displayHeight = metrics.height,
                        densityDpi = metrics.densityDpi,
                        rotation = metrics.rotation,
                    )
                    synchronized(this) {
                        if (active && generation == expectedGeneration &&
                            width == metrics.width && height == metrics.height && rotation == metrics.rotation
                        ) {
                            surfaceDirectActive = false
                            mirrorSurfaceDetached = false
                            captureWidth = activated.firstFrame.width
                            captureHeight = activated.firstFrame.height
                            grabberNeedsRebuild = false
                            secureBlocked = false
                            lastError = ""
                            val key = ControllerSessionKey(generation.toInt(), 0, width, height, rotation)
                            geometryGuard.onGeometryChanged(key)
                            commitFrameLocked(activated.firstFrame)
                        }
                    }
                }
                foregroundPkgCache.invalidate()
                return buildStatusJson()
            } finally {
                Binder.restoreCallingIdentity(identity)
            }
        } finally {
            if (!surfaceAdopted) {
                runCatching { surface?.release() }
            }
        }
    }

    override fun setMirrorSurfaceAttached(
        expectedGeneration: Long,
        attached: Boolean,
        surface: Surface?,
    ): String {
        var surfaceAdopted = false
        try {
            checkCaller()
            val identity = Binder.clearCallingIdentity()
            try {
                synchronized(captureLock) {
                    val (valid, isSurfaceDirect, isMirrorTier) = synchronized(this) {
                        val ok = active && expectedGeneration == generation && !grabberNeedsRebuild
                        Triple(ok, surfaceDirectActive, grabber.activeTier == LocalShizukuCaptureTier.MIRROR_SURFACE)
                    }
                    if (!valid) {
                        return JSONObject()
                            .put("ok", false)
                            .put("supported", true)
                            .put("detached", false)
                            .put("error", "Local Shizuku capture session changed or rebuilding")
                            .toString()
                    }
                    if (!isSurfaceDirect && !isMirrorTier) {
                        return JSONObject()
                            .put("ok", false)
                            .put("supported", false)
                            .put("detached", false)
                            .put("error", "Active tier does not use a mirror VirtualDisplay")
                            .toString()
                    }
                    val startElapsed = SystemClock.elapsedRealtime()
                    val applied = try {
                        if (isSurfaceDirect) {
                            if (attached) {
                                require(surface != null && surface.isValid) { "Mirror reattach Surface is not valid" }
                                surfaceAdopted = true
                                grabber.setExternalMirrorSurface(surface)
                            } else {
                                grabber.setExternalMirrorSurface(null)
                            }
                        } else {
                            grabber.setPipeMirrorSurfaceAttached(attached)
                        }
                    } catch (error: Throwable) {
                        android.util.Log.w(
                            "FGAA",
                            "LocalShizukuService setMirrorSurfaceAttached($attached) failed: ${error.javaClass.simpleName}: ${error.message}",
                        )
                        return JSONObject()
                            .put("ok", false)
                            .put("supported", false)
                            .put("detached", synchronized(this) { mirrorSurfaceDetached })
                            .put("error", error.message ?: error.javaClass.simpleName)
                            .toString()
                    }
                    val elapsedMs = SystemClock.elapsedRealtime() - startElapsed
                    val detachedNow = synchronized(this) {
                        if (applied && active && expectedGeneration == generation) {
                            mirrorSurfaceDetached = !attached
                        }
                        mirrorSurfaceDetached
                    }
                    if (applied) {
                        val actionLabel = if (attached) "recreated" else "released"
                        android.util.Log.i(
                            "FGAA",
                            "LocalShizukuService mirror VirtualDisplay $actionLabel surfaceDirect=$isSurfaceDirect refreshRateHz=${grabber.appliedMirrorRefreshRateHz} elapsedMs=$elapsedMs",
                        )
                    }
                    return JSONObject()
                        .put("ok", applied)
                        .put("supported", applied)
                        .put("detached", detachedNow)
                        .put("refreshRateHz", grabber.appliedMirrorRefreshRateHz.toDouble())
                        .toString()
                }
            } finally {
                Binder.restoreCallingIdentity(identity)
            }
        } finally {
            if (!surfaceAdopted) {
                runCatching { surface?.release() }
            }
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
        lastClientPollMonoMs = SystemClock.elapsedRealtime()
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

    override fun setForegroundObserver(observer: ILocalShizukuForegroundObserver?, targetPackage: String?) {
        checkCaller()
        val normalizedTarget = targetPackage?.trim().orEmpty()
        foregroundObserver = observer
        watchedTargetPackage = normalizedTarget
        foregroundPushPolicy.reset()
        signalForegroundWatcher()
    }

    override fun frame(expectedGeneration: Long): ParcelFileDescriptor {
        checkCaller()
        return frameInternal(expectedGeneration, lastSequence = 0L, outStatus = null)
            ?: error(lastError.ifEmpty { "Local Shizuku has no frame yet" })
    }

    override fun frameIfChanged(
        expectedGeneration: Long,
        lastSequence: Long,
        outStatus: Array<String>?,
    ): ParcelFileDescriptor? {
        checkCaller()
        return frameInternal(expectedGeneration, lastSequence = lastSequence, outStatus = outStatus)
    }

    private fun frameInternal(
        expectedGeneration: Long,
        lastSequence: Long,
        outStatus: Array<String>?,
    ): ParcelFileDescriptor? {
        lastClientPollMonoMs = SystemClock.elapsedRealtime()
        val identity = Binder.clearCallingIdentity()
        try {
            val earlySurfaceDirect = synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                detectGeometryChangeLocked()
                surfaceDirectActive
            }
            if (earlySurfaceDirect) {
                if (outStatus != null && outStatus.isNotEmpty()) {
                    outStatus[0] = buildStatusJson()
                }
                return null
            }

            // Perform blocking rebuild / screencap under captureLock WITHOUT holding synchronized(this),
            // so concurrent touch() calls never stall waiting for captureFrame().
            synchronized(captureLock) {
                val plan = synchronized(this) {
                    check(active && expectedGeneration == generation) {
                        lastError.ifEmpty { "Local Shizuku capture session changed" }
                    }
                    detectGeometryChangeLocked()
                    if (surfaceDirectActive) return@synchronized null
                    val shouldRebuild = grabberNeedsRebuild
                    val shouldGrab = !shouldRebuild && needsCaptureLocked()
                    FrameWorkPlan(
                        shouldRebuild = shouldRebuild,
                        shouldGrab = shouldGrab,
                        preferredTier = preferredTier,
                        width = width,
                        height = height,
                        captureWidth = captureWidth.takeIf { it > 0 } ?: width,
                        captureHeight = captureHeight.takeIf { it > 0 } ?: height,
                        densityDpi = densityDpi,
                        rotation = rotation,
                    )
                }

                if (plan == null) {
                    if (outStatus != null && outStatus.isNotEmpty()) {
                        outStatus[0] = buildStatusJson()
                    }
                    return null
                }

                if (plan.shouldRebuild) {
                    try {
                        val rebuildStart = SystemClock.elapsedRealtime()
                        val targetCapture = if (plan.preferredTier == 3) {
                            CaptureSize(plan.width, plan.height)
                        } else {
                            CaptureScaling.recognitionCaptureSize(plan.width, plan.height)
                        }
                        val activated = grabber.start(
                            preferredTier = plan.preferredTier,
                            captureWidth = targetCapture.width,
                            captureHeight = targetCapture.height,
                            displayWidth = plan.width,
                            displayHeight = plan.height,
                            densityDpi = plan.densityDpi,
                            rotation = plan.rotation,
                        )
                        val rebuildMs = SystemClock.elapsedRealtime() - rebuildStart
                        android.util.Log.i(
                            "FGAA",
                            "LocalShizukuService rebuilt after rotation tier=${activated.tier.name} display=${plan.width}x${plan.height} capture=${activated.firstFrame.width}x${activated.firstFrame.height} rot=${plan.rotation} rebuildMs=$rebuildMs fallbacks=${activated.fallbackReasons}",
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
                    val wasDetached = synchronized(this) {
                        mirrorSurfaceDetached && !surfaceDirectActive &&
                            grabber.activeTier == LocalShizukuCaptureTier.MIRROR_SURFACE
                    }
                    if (wasDetached) {
                        runCatching {
                            if (grabber.setPipeMirrorSurfaceAttached(true)) {
                                synchronized(this) { mirrorSurfaceDetached = false }
                            }
                        }
                    }
                    try {
                        val grabbed = grabber.captureFrame(plan.captureWidth, plan.captureHeight)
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
                    } catch (noNewFrame: NoNewMirrorFrameException) {
                        // Tier 1 MIRROR_SURFACE is healthy and already initialized, just no compositor update yet
                        // (e.g. static screen right after FLAG_SECURE cleared): keep secureBlocked without degrading.
                        val rethrowSecure = synchronized(this) {
                            if (generation == expectedGeneration && latest == null && secureBlocked) {
                                SecureSurfaceException(
                                    lastError.ifEmpty { "FLAG_SECURE protected screen" },
                                    noNewFrame,
                                )
                            } else {
                                null
                            }
                        }
                        if (rethrowSecure != null) {
                            throw rethrowSecure
                        }
                    }
                }
            }

            val descriptor = synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                val snapshot = checkNotNull(latest) { lastError.ifEmpty { "Local Shizuku has no frame yet" } }
                if (lastSequence > 0L && snapshot.sequence == lastSequence) {
                    null
                } else {
                    createFrameTransferLocked(expectedGeneration)
                }
            }
            if (outStatus != null && outStatus.isNotEmpty()) {
                outStatus[0] = buildStatusJson()
            }
            return descriptor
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
        val captureWidth: Int,
        val captureHeight: Int,
        val densityDpi: Int,
        val rotation: Int,
    )

    private fun createFrameTransferLocked(expectedGeneration: Long): ParcelFileDescriptor {
        val snapshot = checkNotNull(latest) { lastError.ifEmpty { "Local Shizuku has no frame yet" } }
        check(snapshot.generation == expectedGeneration) { "Local Shizuku frame belongs to an expired session" }
        check(writers.size < 2) { "Too many pending local Shizuku frames" }
        val transfer = VirtualFrameTransfer(snapshot, workerHandler, executor = transferExecutor) { completed ->
            synchronized(this) {
                writers.remove(completed)
                // Recycle retired BGR arrays once the last pipe writer finishes reading them (fixes spare recycle race).
                if (latest?.bgr !== completed.bgr && writers.none { it.references(completed.bgr) }) {
                    spare.set(completed.bgr)
                }
            }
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

    override fun pressKey(expectedGeneration: Long, keyCode: Int): String {
        checkCaller()
        require(keyCode > 0) { "Invalid key code: $keyCode" }
        val identity = Binder.clearCallingIdentity()
        try {
            val nowMono = SystemClock.elapsedRealtime()
            val interactive = readScreenInteractive()
            val locked = readKeyguardLocked()
            val fgPkg = readTopForegroundPackage()
            cachedScreenInteractive = interactive
            cachedScreenLocked = locked
            lastScreenCheckMonoMs = nowMono
            foregroundPkgCache.record(fgPkg, nowMono)

            synchronized(this) {
                check(active && expectedGeneration == generation) {
                    lastError.ifEmpty { "Local Shizuku capture session changed" }
                }
                if (!interactive || locked) {
                    cancelActiveTouchesLocked()
                    error("SCREEN_LOCKED: Display is off or locked; refusing key injection")
                }
                if (!OverlayVisibilityPolicy.isFgoPackage(fgPkg)) {
                    cancelActiveTouchesLocked()
                    error("UNSAFE_FOREGROUND_APP: Refusing key injection while foreground package is '$fgPkg'")
                }
                if (detectGeometryChangeLocked()) {
                    error("Display geometry or orientation changed; key input cancelled")
                }
                val validation = geometryGuard.validateInput(
                    captureSession = expectedGeneration.toInt(),
                    displayId = Display.DEFAULT_DISPLAY,
                    width = width,
                    height = height,
                    orientation = rotation,
                )
                if (validation is GeometryValidation.Rejected) {
                    cancelActiveTouchesLocked()
                    error(validation.reason)
                }
                val controller = input ?: VirtualInput(
                    context = context,
                    displayId = Display.DEFAULT_DISPLAY,
                    width = width,
                    height = height,
                    allowDefaultDisplay = true,
                ).also { input = it }
                controller.pressKey(keyCode)
            }
            return JSONObject()
                .put("ok", true)
                .put("displayId", Display.DEFAULT_DISPLAY)
                .put("keyCode", keyCode)
                .put("foregroundPkg", fgPkg)
                .toString()
        } catch (failure: ReflectiveOperationException) {
            throw IllegalStateException("Local Shizuku input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } catch (failure: LinkageError) {
            throw IllegalStateException("Local Shizuku input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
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

    /**
     * Launches a strictly whitelisted FGO package onto the default display (displayId = 0)
     * using the privileged Shizuku shell context so Android 10+ BAL and OEM background-launch
     * restrictions (MIUI / HyperOS / ColorOS) never block agent-initiated launches.
     */
    override fun launchGame(packageName: String): String {
        checkCaller()
        val pkg = packageName.trim()
        require(pkg in io.github.fate_grand_automata.scripts.enums.GameServers.packageNames) {
            "Unsupported game package: $pkg"
        }
        val identity = Binder.clearCallingIdentity()
        try {
            val currentFg = readTopForegroundPackage()
            if (currentFg == pkg) {
                return JSONObject()
                    .put("ok", true)
                    .put("packageName", pkg)
                    .put("displayId", Display.DEFAULT_DISPLAY)
                    .put("alreadyForeground", true)
                    .put("foregroundPkg", currentFg)
                    .toString()
            }
            val launchContext = runCatching {
                context.createPackageContext("com.android.shell", 0)
            }.getOrDefault(context)
            val intent = checkNotNull(
                launchContext.packageManager.getLaunchIntentForPackage(pkg)
                    ?: context.packageManager.getLaunchIntentForPackage(pkg),
            ) {
                "Game is not installed or has no launcher: $pkg"
            }
            intent.flags = (intent.flags and Intent.FLAG_ACTIVITY_MULTIPLE_TASK.inv()) or Intent.FLAG_ACTIVITY_NEW_TASK
            val optionsBundle = if (Build.VERSION.SDK_INT >= 26) {
                ActivityOptions.makeBasic().apply {
                    launchDisplayId = Display.DEFAULT_DISPLAY
                }.toBundle()
            } else {
                Bundle.EMPTY
            }
            val userId = ownerUid / 100000
            try {
                VirtualGameLauncher.start(intent, optionsBundle, userId)
            } catch (primaryError: Exception) {
                val component = intent.component?.flattenToShortString()
                if (component.isNullOrBlank()) throw primaryError
                val cmd = buildList {
                    add("am")
                    add("start")
                    add("--user")
                    add(userId.toString())
                    if (Build.VERSION.SDK_INT >= 26) {
                        add("--display")
                        add(Display.DEFAULT_DISPLAY.toString())
                    }
                    add("-a")
                    add(Intent.ACTION_MAIN)
                    add("-c")
                    add(Intent.CATEGORY_LAUNCHER)
                    add("-n")
                    add(component)
                }
                val process = ProcessBuilder(cmd).redirectErrorStream(true).start()
                val output = runCatching {
                    process.inputStream.bufferedReader().readText().trim()
                }.getOrDefault("")
                val done = process.waitFor(10, TimeUnit.SECONDS)
                if (!done || process.exitValue() != 0) {
                    if (!done) process.destroyForcibly()
                    throw IllegalStateException(
                        output.ifEmpty { primaryError.message ?: "Unable to launch game via Shizuku" },
                        primaryError,
                    )
                }
            }
            return JSONObject()
                .put("ok", true)
                .put("packageName", pkg)
                .put("displayId", Display.DEFAULT_DISPLAY)
                .put("alreadyForeground", false)
                .put("foregroundPkg", readTopForegroundPackage())
                .toString()
        } finally {
            foregroundPkgCache.invalidate()
            Binder.restoreCallingIdentity(identity)
        }
    }

    override fun destroy() {
        val caller = Binder.getCallingUid()
        check(caller == ownerUid || caller == 0 || caller == 2000) { "Unauthorized service shutdown" }
        foregroundObserver = null
        watchedTargetPackage = ""
        synchronized(captureLock) {
            synchronized(this) {
                releaseStateLocked()
                death?.let { owner?.unlinkToDeath(it, 0) }
                owner = null
                death = null
            }
            runCatching { grabber.release() }
        }
        runCatching { transferExecutor.shutdownNow() }
        captureThread.quitSafely()
        worker.quitSafely()
        System.exit(0)
    }

    private fun commitFrameLocked(grabbed: GrabbedFrame) {
        val seq = frames.incrementAndGet()
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        captureWidth = grabbed.width
        captureHeight = grabbed.height
        val key = ControllerSessionKey(generation.toInt(), 0, width, height, rotation)
        geometryGuard.onFrameCaptured(key, geometryGuard.geometryEpoch, seq, nowMono)
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        val previous = latest
        latest = VirtualFrame(generation, seq, grabbed.width, grabbed.height, grabbed.bgr)
        // Only recycle after retiring the snapshot, and never while a pipe writer can still read it.
        if (previous != null && writers.none { it.references(previous.bgr) }) {
            spare.set(previous.bgr)
        }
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
        spare.set(null)
        writers.clear()

        width = current.width
        height = current.height
        densityDpi = current.densityDpi
        rotation = current.rotation
        grabberNeedsRebuild = true
        foregroundPkgCache.invalidate()

        geometryGuard.onGeometryChanged(ControllerSessionKey(generation.toInt(), 0, width, height, rotation))
        return true
    }

    private fun rebuildGrabberIfNeeded(expectedGeneration: Long) {
        val identity = Binder.clearCallingIdentity()
        try {
            synchronized(captureLock) {
                val plan = synchronized(this) {
                    if (!active || generation != expectedGeneration || !grabberNeedsRebuild) return
                    if (surfaceDirectActive) {
                        // Release old external mirror so SurfaceFlinger stops pushing stale dims into old App Surface;
                        // App will rebuild its ImageReader and call updateCaptureSurface().
                        null
                    } else {
                        FrameWorkPlan(
                            shouldRebuild = true,
                            shouldGrab = false,
                            preferredTier = preferredTier,
                            width = width,
                            height = height,
                            captureWidth = captureWidth.takeIf { it > 0 } ?: width,
                            captureHeight = captureHeight.takeIf { it > 0 } ?: height,
                            densityDpi = densityDpi,
                            rotation = rotation,
                        )
                    }
                }
                if (plan == null) {
                    runCatching { grabber.release() }
                    return
                }
                try {
                    val rebuildStart = SystemClock.elapsedRealtime()
                    val targetCapture = if (plan.preferredTier == 3) {
                        CaptureSize(plan.width, plan.height)
                    } else {
                        CaptureScaling.recognitionCaptureSize(plan.width, plan.height)
                    }
                    val activated = grabber.start(
                        preferredTier = plan.preferredTier,
                        captureWidth = targetCapture.width,
                        captureHeight = targetCapture.height,
                        displayWidth = plan.width,
                        displayHeight = plan.height,
                        densityDpi = plan.densityDpi,
                        rotation = plan.rotation,
                    )
                    val rebuildMs = SystemClock.elapsedRealtime() - rebuildStart
                    android.util.Log.i(
                        "FGAA",
                        "LocalShizukuService rebuilt after rotation tier=${activated.tier.name} display=${plan.width}x${plan.height} capture=${activated.firstFrame.width}x${activated.firstFrame.height} rot=${plan.rotation} rebuildMs=$rebuildMs fallbacks=${activated.fallbackReasons}",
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
        val focused = runCatching { VirtualGameLauncher.inspectFocusedDefaultDisplayTask() }.getOrNull()
        val tasks = runCatching { VirtualGameLauncher.inspectRunningTasks(context) }.getOrDefault(emptyList())
        OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(tasks = tasks, focusedTask = focused)
    }.getOrDefault("")

    /**
     * Queries PowerManager / KeyguardManager / ActivityTaskManager OUTSIDE `synchronized(this)` so
     * status heartbeats never block concurrent [touch] calls.
     */
    private fun buildStatusJson(): String {
        val identity = Binder.clearCallingIdentity()
        try {
            val isActiveSnapshot = synchronized(this) { active }
            val fallbackGeometry = if (!isActiveSnapshot) runCatching { readDefaultDisplayGeometry() }.getOrNull() else null
            val request = foregroundRequests.revision
            val observedAtNs = SystemClock.elapsedRealtimeNanos()
            val nowMono = observedAtNs / 1_000_000L
            val interactive = readScreenInteractive()
            val locked = readKeyguardLocked()
            val fgPkg = if (isActiveSnapshot) {
                foregroundPkgCache.getOrRefresh(nowMono) { readTopForegroundPackage() }
            } else {
                ""
            }
            cachedScreenInteractive = interactive
            cachedScreenLocked = locked
            lastScreenCheckMonoMs = nowMono
            return synchronized(this) {
                val reportedW = if (active) width else (fallbackGeometry?.width ?: width)
                val reportedH = if (active) height else (fallbackGeometry?.height ?: height)
                val reportedRot = if (active) rotation else (fallbackGeometry?.rotation ?: rotation)
                val reportedCapW = if (active && captureWidth > 0) captureWidth else reportedW
                val reportedCapH = if (active && captureHeight > 0) captureHeight else reportedH
                val awaiting = if (surfaceDirectActive) {
                    geometryGuard.awaitingFreshFrame || grabberNeedsRebuild
                } else {
                    geometryGuard.awaitingFreshFrame || latest == null
                }
                JSONObject()
                    .put("protocol", 1)
                    .put("uid", Process.myUid())
                    .put("pid", Process.myPid())
                    .put("active", active)
                    .put("generation", generation)
                    .put("displayId", Display.DEFAULT_DISPLAY)
                    .put("tier", grabber.activeTier.name)
                    .put("tierCode", grabber.activeTier.code)
                    .put("surfaceDirect", surfaceDirectActive)
                    .put("mirrorSurfaceDetached", mirrorSurfaceDetached)
                    .put("mirrorRefreshRateHz", grabber.appliedMirrorRefreshRateHz.toDouble())
                    .put("width", reportedW)
                    .put("height", reportedH)
                    .put("displayWidth", reportedW)
                    .put("displayHeight", reportedH)
                    .put("captureWidth", reportedCapW)
                    .put("captureHeight", reportedCapH)
                    .put("rotation", reportedRot)
                    .put("geometryEpoch", geometryGuard.geometryEpoch)
                    .put("awaitingFreshFrame", awaiting)
                    .put("frames", frames.get())
                    .put("mirrorPending", !surfaceDirectActive && grabber.mirrorPending)
                    .put("lastFrameAtMs", lastFrameAtMs)
                    .put("lastFrameWallMs", lastFrameWallMs)
                    .put("contacts", input?.contacts ?: 0)
                    .put("foregroundCurrent", foregroundRequests.accepts(request, interactive, locked))
                    .put("foregroundObservedAtNs", observedAtNs)
                    .put("foregroundPkg", fgPkg)
                    .put("foregroundObserverActive", foregroundObserver != null && taskStackListenerActive)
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

    private fun signalForegroundWatcher() {
        fgWatchLock.withLock {
            foregroundRequests.invalidate()
            foregroundPkgCache.invalidate()
            fgWatchCondition.signalAll()
        }
    }

    private fun stopForegroundWatcherLocked() {
        fgWatchEpoch++
        foregroundPushPolicy.reset()
        signalForegroundWatcher()
    }

    private fun startForegroundWatcherLocked(expectedGeneration: Long) {
        val myEpoch = ++fgWatchEpoch
        foregroundPushPolicy.reset()
        signalForegroundWatcher()
        Thread({
            val subscription = runCatching {
                TaskStackWakeup.register { if (myEpoch == fgWatchEpoch) signalForegroundWatcher() }
            }.getOrNull()
            if (subscription == null) android.util.Log.i("FGAA", "Task listener unavailable, polling display 0")
            if (myEpoch == fgWatchEpoch) {
                taskStackListenerActive = subscription != null
            }
            try {
                watchForeground(expectedGeneration, myEpoch, subscription != null)
            } finally {
                if (myEpoch == fgWatchEpoch) {
                    taskStackListenerActive = false
                }
                subscription?.close()
            }
        }, "FGAA local shizuku fg watch").apply {
            isDaemon = true
            start()
        }
    }

    private fun watchForeground(expectedGeneration: Long, myEpoch: Long, listening: Boolean) {
        var consumed = -1L
        var confirm = false
        var earliest = 0L
        while (true) {
            val request = fgWatchLock.withLock {
                if (myEpoch != fgWatchEpoch) return
                if (consumed == foregroundRequests.revision) {
                    fgWatchCondition.await(if (confirm) 120L else FOREGROUND_WATCH_INTERVAL_MS, TimeUnit.MILLISECONDS)
                }
                // Bound event storms without extending the deadline for each new callback.
                while (myEpoch == fgWatchEpoch) {
                    val remaining = earliest - SystemClock.elapsedRealtime()
                    if (remaining <= 0L) break
                    fgWatchCondition.await(remaining, TimeUnit.MILLISECONDS)
                }
                foregroundRequests.revision
            }
            val signalled = request != consumed
            consumed = request
            val forceQuery = !listening || signalled || confirm
            confirm = listening && signalled
            earliest = SystemClock.elapsedRealtime() + 45L

            val keepRunning = synchronized(this@LocalShizukuService) {
                active && generation == expectedGeneration && fgWatchEpoch == myEpoch && owner?.isBinderAlive == true
            }
            if (!keepRunning) break

            val observer = foregroundObserver ?: continue
            val targetPkg = watchedTargetPackage

            val identity = Binder.clearCallingIdentity()
            // Stack changes and the settling check bypass cached task data. The heartbeat
            // still samples power state and shares the short task cache with frame polls.
            if (forceQuery) foregroundPkgCache.invalidate()
            val observedAtNs = SystemClock.elapsedRealtimeNanos()
            val snapshot = try {
                val interactive = readScreenInteractive()
                val locked = readKeyguardLocked()
                val fgPkg = foregroundPkgCache.getOrRefresh(observedAtNs / 1_000_000L) { readTopForegroundPackage() }
                synchronized(this@LocalShizukuService) {
                    if (fgWatchEpoch != myEpoch || generation != expectedGeneration || !active) return
                }
                if (!foregroundRequests.accepts(request, interactive, locked)) continue
                cachedScreenInteractive = interactive
                cachedScreenLocked = locked
                lastScreenCheckMonoMs = SystemClock.elapsedRealtime()
                LocalShizukuForegroundSnapshot(
                    foregroundPkg = fgPkg,
                    screenInteractive = interactive,
                    screenLocked = locked,
                )
            } catch (_: Exception) {
                continue
            } finally {
                Binder.restoreCallingIdentity(identity)
            }

            val nowMono = SystemClock.elapsedRealtime()
            val decision = foregroundPushPolicy.evaluate(
                nowMonoMs = nowMono,
                current = snapshot,
                targetPackage = targetPkg,
                lastClientPollMonoMs = lastClientPollMonoMs,
            )
            if (!decision.shouldPush) continue

            var settled = false
            var binderFailed = false
            try {
                // Synchronous Binder call (no locks held!): delivers state immediately AND triggers
                // kernel/OEM sync-binder thaw (e.g. HyperOS greezer sync_binder4) if app was frozen.
                settled = observer.onForegroundStateChanged(
                    snapshot.foregroundPkg,
                    snapshot.screenInteractive,
                    snapshot.screenLocked,
                    expectedGeneration,
                    observedAtNs,
                )
            } catch (error: Exception) {
                binderFailed = true
                android.util.Log.w(
                    "FGAA",
                    "LocalShizukuService foreground push failed (${decision.reason}): ${error.message}",
                )
            }

            // Fallback only if sync-binder itself failed while host binder is still alive (e.g. BR_FROZEN_REPLY)
            // and we are running as root UID 0 with FGO in foreground.
            if (binderFailed &&
                Process.myUid() == 0 &&
                owner?.isBinderAlive == true &&
                snapshot.screenInteractive &&
                !snapshot.screenLocked &&
                OverlayVisibilityPolicy.isFgoPackage(snapshot.foregroundPkg, targetPkg)
            ) {
                wakeOwnerSessionServiceAsRoot(snapshot, expectedGeneration, observedAtNs)
            }

            if (myEpoch == fgWatchEpoch && observer === foregroundObserver) {
                foregroundPushPolicy.recordPushResult(
                    nowMonoMs = SystemClock.elapsedRealtime(),
                    pushed = snapshot,
                    settled = settled,
                )
            }
        }
    }

    private fun wakeOwnerSessionServiceAsRoot(snapshot: LocalShizukuForegroundSnapshot, generation: Long, observedAtNs: Long) {
        val userId = ownerUid / 100000
        runCatching {
            val process = ProcessBuilder(
                "am",
                "start-foreground-service",
                "--user",
                userId.toString(),
                "-n",
                "$ownerPackage/.LocalShizukuSessionService",
                "-a",
                "foreground-sync",
                "--el", "generation", generation.toString(),
                "--el", "foregroundObservedAtNs", observedAtNs.toString(),
                "--es",
                "foregroundPkg",
                snapshot.foregroundPkg,
                "--ez",
                "screenInteractive",
                snapshot.screenInteractive.toString(),
                "--ez",
                "screenLocked",
                snapshot.screenLocked.toString(),
            ).redirectErrorStream(true).start()
            val done = process.waitFor(3, TimeUnit.SECONDS)
            if (!done) process.destroyForcibly()
        }.onFailure {
            android.util.Log.w("FGAA", "LocalShizukuService root foreground-sync fallback failed", it)
        }
    }

    /** Clears in-memory state under `synchronized(this)`; caller MUST release [grabber] under [captureLock]. */
    private fun releaseStateLocked() {
        active = false
        taskStackListenerActive = false
        stopForegroundWatcherLocked()
        runCatching { displayManager?.unregisterDisplayListener(displayListener) }
        cancelActiveTouchesLocked()
        input = null
        geometryGuard.stop()
        latest = null
        writers.toList().forEach { it.cancel("Local Shizuku capture stopped") }
        spare.set(null)
        writers.clear()
        width = 0
        height = 0
        captureWidth = 0
        captureHeight = 0
        surfaceDirectActive = false
        mirrorSurfaceDetached = false
        rotation = 0
        grabberNeedsRebuild = false
        frames.set(0)
        lastFrameAtMs = 0L
        lastFrameWallMs = 0L
        foregroundPkgCache.invalidate()
    }

    companion object {
        private const val TOUCH_SCREEN_CHECK_CACHE_MS = 400L
        internal const val FOREGROUND_PKG_CACHE_MS = 400L
        private const val FOREGROUND_WATCH_INTERVAL_MS = 350L
    }
}
