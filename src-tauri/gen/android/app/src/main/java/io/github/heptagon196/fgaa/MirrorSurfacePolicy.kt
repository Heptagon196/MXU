package io.github.heptagon196.fgaa

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Shared policy constants for mirror capture VirtualDisplays (never applied to game-rendering VirtualDisplayService). */
internal object MirrorVirtualDisplayPolicy {
    /**
     * 12 Hz mirror cap (<=83.3 ms worst-case frame latency; clean divisor of 60 Hz & 120 Hz).
     * FGA never polls faster than 100 ms (10 Hz), so 12 Hz preserves zero farming speed loss while
     * slashing SurfaceFlinger client composition and Binder queueBuffer/dequeueBuffer traffic.
     */
    const val MIRROR_CAPTURE_REFRESH_RATE_HZ = 12f

    /** Grace period before releasing a Shizuku mirror VirtualDisplay while idle so rapid back-to-back reads stay instant. */
    const val DEFAULT_IDLE_DETACH_GRACE_MS = 3_000L

    /** Bounded wait for a freshly composited frame after recreating a detached Shizuku mirror VirtualDisplay. */
    const val REATTACH_FRAME_WAIT_MS = 600L

    /**
     * Idle `VirtualDisplay.setSurface(null)` detach is intentionally disabled for MediaProjection:
     * Android 14+ single-use consent tokens cannot recreate a VirtualDisplay, and calling
     * `setSurface(null) -> setSurface(surface)` on Android 16 (SDK 36 / HyperOS) transitions the
     * display to `mWindowManagerMirroring=false` with its own layerStack, permanently losing
     * Display 0 mirroring (solid black frames). MediaProjection keeps the 12 Hz cap without detach.
     */
    const val MEDIA_PROJECTION_IDLE_DETACH_ENABLED = false

    /** Returns the API 34+ mirror refresh-rate cap, or 0f (uncapped) on older Android versions. */
    fun targetRefreshRateHz(sdkInt: Int): Float =
        if (sdkInt >= 34) MIRROR_CAPTURE_REFRESH_RATE_HZ else 0f

    /** Returns whether MediaProjection mirror displays should detach their Surface while idle. */
    fun shouldEnableMediaProjectionIdleDetach(): Boolean = MEDIA_PROJECTION_IDLE_DETACH_ENABLED
}

/** Immutable geometry & mode spec remembered by a Shizuku mirror so idle detach can recreate it cleanly. */
internal data class MirrorDisplaySpec(
    val displayWidth: Int,
    val displayHeight: Int,
    val captureWidth: Int,
    val captureHeight: Int,
    val densityDpi: Int,
    val externalSurfaceMode: Boolean,
)

/**
 * Pure JVM-testable lifecycle and Binder `Surface` ownership slot for Shizuku Tier 1 mirror displays.
 *
 * - On Android 16 (SDK 36 / HyperOS), calling `VirtualDisplay.setSurface(null) -> setSurface(surface)`
 *   on a `displayIdToMirror=0` virtual display drops Display 0 mirroring (`Layerstack` becomes the
 *   virtual display's own ID -> black frames). Instead, [detach] releases the mirror display handle
 *   completely (keeping [MirrorDisplaySpec] alive) and [reattachExternal]/[reattachPipe] recreates a
 *   fresh mirror display (`~10 ms`, preserving `displayIdToMirror=0` and `12 Hz`).
 * - Tracks Binder-unparceled external [S] handles in `externalSurfaceMode` and deterministically calls
 *   [releaseOwnedSurface] AFTER releasing the display handle on detach, replacement, failure, or
 *   teardown so `fgaa_local_shizuku` never logs `A resource failed to call Surface.release.`.
 * - In pipe mode (`externalSurfaceMode == false`), the `Surface` belongs to our local `ImageReader`,
 *   so [releaseOwnedSurface] is NEVER invoked for pipe surfaces.
 */
internal class ShizukuMirrorDisplaySlot<D : Any, S : Any>(
    private val createDisplay: (spec: MirrorDisplaySpec, surface: S) -> D,
    private val releaseDisplay: (display: D) -> Unit,
    private val releaseOwnedSurface: (surface: S) -> Unit,
) {
    private var spec: MirrorDisplaySpec? = null
    private var activeDisplay: D? = null
    private var ownedExternalSurface: S? = null
    private var detached: Boolean = false

    val isActive: Boolean get() = spec != null
    val isDetached: Boolean get() = spec != null && detached
    val isExternalMode: Boolean get() = spec?.externalSurfaceMode == true
    val currentDisplay: D? get() = activeDisplay
    val currentSpec: MirrorDisplaySpec? get() = spec

    fun startExternal(spec: MirrorDisplaySpec, surface: S): D {
        require(spec.externalSurfaceMode) { "startExternal requires externalSurfaceMode=true" }
        releaseAll()
        val created = try {
            createDisplay(spec, surface)
        } catch (error: Throwable) {
            runCatching { releaseOwnedSurface(surface) }
            throw error
        }
        this.spec = spec
        this.activeDisplay = created
        this.ownedExternalSurface = surface
        this.detached = false
        return created
    }

    fun startPipe(spec: MirrorDisplaySpec, readerSurface: S): D {
        require(!spec.externalSurfaceMode) { "startPipe requires externalSurfaceMode=false" }
        releaseAll()
        val created = createDisplay(spec, readerSurface)
        this.spec = spec
        this.activeDisplay = created
        this.ownedExternalSurface = null
        this.detached = false
        return created
    }

    /** Releases the active mirror display (and any Binder-owned external Surface) while preserving [spec]. */
    fun detach(): Boolean {
        if (spec == null) return false
        releaseDisplayAndOwnedSurfaceOnly()
        detached = true
        return true
    }

    /** Recreates the external mirror display using the saved [spec] and takes ownership of [surface]. */
    fun reattachExternal(surface: S): Boolean {
        val currentSpec = spec
        if (currentSpec == null || !currentSpec.externalSurfaceMode) {
            runCatching { releaseOwnedSurface(surface) }
            return false
        }
        releaseDisplayAndOwnedSurfaceOnly()
        detached = true
        val created = try {
            createDisplay(currentSpec, surface)
        } catch (error: Throwable) {
            runCatching { releaseOwnedSurface(surface) }
            throw error
        }
        activeDisplay = created
        ownedExternalSurface = surface
        detached = false
        return true
    }

    /** Recreates the pipe mirror display using the saved [spec] and the `ImageReader`-owned [readerSurface]. */
    fun reattachPipe(readerSurface: S): Boolean {
        val currentSpec = spec
        if (currentSpec == null || currentSpec.externalSurfaceMode) {
            return false
        }
        releaseDisplayAndOwnedSurfaceOnly()
        detached = true
        val created = createDisplay(currentSpec, readerSurface)
        activeDisplay = created
        detached = false
        return true
    }

    fun releaseAll() {
        spec = null
        detached = false
        releaseDisplayAndOwnedSurfaceOnly()
    }

    private fun releaseDisplayAndOwnedSurfaceOnly() {
        val oldDisplay = activeDisplay
        val oldSurface = ownedExternalSurface
        activeDisplay = null
        ownedExternalSurface = null
        if (oldDisplay != null) {
            runCatching { releaseDisplay(oldDisplay) }
        }
        if (oldSurface != null) {
            runCatching { releaseOwnedSurface(oldSurface) }
        }
    }
}

/**
 * Pure JVM-testable idle detach & on-demand recreate state machine scoped strictly to Shizuku
 * mirror capture displays (`LocalShizukuCapture` / `LocalShizukuService`).
 *
 * - Releases the mirror `VirtualDisplay` (or `SurfaceControl` display) once all consumers (battle,
 *   detection, preview, recording, and recent frame reads) have been idle for [idleGraceMs]
 *   (default `3_000 ms`), dropping idle `SurfaceFlinger` / Binder traffic to zero.
 * - Recreates the mirror display (`displayIdToMirror=0`, `12 Hz`) immediately on any demand
 *   (battle start, `acquireMat`, `acquireFrame`, screenshot, preview) with serialized transition
 *   locking so concurrent callers wait cleanly for a single recreate + bounded fresh-frame settle.
 * - Permanently disables future idle detaches for the current session if an OEM rejects detach or
 *   recreate, while keeping [isDetached] / [isReattachPending] true on failed recreate so subsequent
 *   demand retries cleanly instead of leaving capture permanently detached.
 */
internal class MirrorIdleSurfaceController(
    private val idleGraceMs: Long = MirrorVirtualDisplayPolicy.DEFAULT_IDLE_DETACH_GRACE_MS,
    private val clockMs: () -> Long,
    private val isBusy: () -> Boolean,
    private val scheduleCheck: (delayMs: Long, action: Runnable) -> Unit = { _, _ -> },
    private val cancelCheck: (action: Runnable) -> Unit = {},
    private val onDetach: () -> Boolean,
    private val onReattach: (waitForFreshFrame: Boolean) -> Boolean,
) {
    init {
        require(idleGraceMs >= 0L) { "idleGraceMs must be non-negative" }
    }

    private val stateLock = Any()
    private val transitionLock = ReentrantLock()

    private var active = false
    private var firstFrameReady = false
    @Volatile private var detachSupportedFast = true
    @Volatile private var detachedFast = false
    @Volatile private var reattachPendingFast = false
    @Volatile private var lastDemandMonoMs = 0L
    private var pendingCheck: Runnable? = null

    val isDetached: Boolean get() = detachedFast
    val isReattachPending: Boolean get() = detachedFast && reattachPendingFast
    val isDetachSupported: Boolean get() = detachSupportedFast
    val hasPendingCheck: Boolean get() = synchronized(stateLock) { pendingCheck != null }

    fun activate(nowMonoMs: Long = clockMs()) {
        synchronized(stateLock) {
            cancelPendingLocked()
            active = true
            firstFrameReady = false
            detachSupportedFast = true
            detachedFast = false
            reattachPendingFast = false
            lastDemandMonoMs = nowMonoMs
        }
    }

    fun onFirstFramePublished(nowMonoMs: Long = clockMs()) {
        synchronized(stateLock) {
            if (!active) return
            firstFrameReady = true
            lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
            scheduleIdleCheckIfEligibleLocked(nowMonoMs)
        }
    }

    fun onResized(nowMonoMs: Long = clockMs()) {
        synchronized(stateLock) {
            cancelPendingLocked()
            firstFrameReady = false
            detachedFast = false
            reattachPendingFast = false
            lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
        }
    }

    fun stop() {
        synchronized(stateLock) {
            cancelPendingLocked()
            active = false
            firstFrameReady = false
            detachedFast = false
            reattachPendingFast = false
        }
    }

    fun markDetachUnsupported() {
        synchronized(stateLock) {
            cancelPendingLocked()
            detachSupportedFast = false
            if (!detachedFast) {
                reattachPendingFast = false
            }
        }
    }

    /**
     * Non-blocking demand hook for callers that cannot invoke blocking [onReattach] (for example the
     * Android main thread on a Binder-backed Shizuku mirror). Records demand, cancels any pending
     * idle detach check, and flags [isReattachPending] if currently detached so a worker thread
     * reattaches cleanly without risking a failed [onReattach] call.
     * Returns `true` if the surface is currently detached and requires worker reattach.
     */
    fun recordDemandWithoutReattach(nowMonoMs: Long = clockMs()): Boolean {
        lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
        synchronized(stateLock) {
            if (!active) return false
            cancelPendingLocked()
            if (detachedFast) {
                reattachPendingFast = true
                return true
            }
            if (firstFrameReady && detachSupportedFast && !isBusy()) {
                scheduleIdleCheckIfEligibleLocked(nowMonoMs)
            }
            return false
        }
    }

    /**
     * Fast-path demand hook called before acquiring a frame or when starting a battle/preview/recording.
     * - When already attached, updates [lastDemandMonoMs] lock-free and cancels/reschedules any pending detach.
     * - When detached, serializes reattach under [transitionLock] so concurrent callers never double-attach.
     * Returns `true` if the mirror surface is attached upon return.
     */
    fun noteDemandAndEnsureAttached(
        waitForFreshFrame: Boolean = true,
        nowMonoMs: Long = clockMs(),
    ): Boolean {
        lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
        if (!detachedFast) {
            synchronized(stateLock) {
                if (!active) return false
                cancelPendingLocked()
                if (firstFrameReady && detachSupportedFast && !isBusy()) {
                    scheduleIdleCheckIfEligibleLocked(nowMonoMs)
                }
            }
            if (!detachedFast) return true
        }

        return transitionLock.withLock {
            val shouldReattach = synchronized(stateLock) {
                if (!active) return@withLock false
                lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
                cancelPendingLocked()
                detachedFast
            }
            if (!shouldReattach) {
                synchronized(stateLock) {
                    if (active && firstFrameReady && detachSupportedFast && !isBusy()) {
                        scheduleIdleCheckIfEligibleLocked(clockMs())
                    }
                }
                return@withLock true
            }

            val ok = runCatching { onReattach(waitForFreshFrame) }.getOrDefault(false)
            val attachedNow = synchronized(stateLock) {
                if (ok) {
                    detachedFast = false
                    reattachPendingFast = false
                    lastDemandMonoMs = maxOf(lastDemandMonoMs, clockMs())
                    if (active && firstFrameReady && detachSupportedFast && !isBusy()) {
                        scheduleIdleCheckIfEligibleLocked(lastDemandMonoMs)
                    }
                    true
                } else {
                    // Keep detachedFast=true so subsequent demand retries reattach instead of
                    // leaving VirtualDisplay.surface permanently null while reporting attached.
                    detachSupportedFast = false
                    if (active) {
                        detachedFast = true
                        reattachPendingFast = true
                    } else {
                        detachedFast = false
                        reattachPendingFast = false
                    }
                    false
                }
            }
            attachedNow
        }
    }

    /**
     * Notifies the controller that a consumer (battle, detection, preview, recording) started or stopped.
     * - When busy: cancels pending detach and either reattaches immediately ([allowReattach] = true)
     *   or records non-blocking demand ([allowReattach] = false) for a worker thread to reattach.
     * - When newly idle: starts a fresh [idleGraceMs] grace period from [nowMonoMs].
     */
    fun onConsumerStateChanged(
        nowMonoMs: Long = clockMs(),
        allowReattach: Boolean = true,
    ) {
        if (isBusy()) {
            if (allowReattach) {
                noteDemandAndEnsureAttached(waitForFreshFrame = false, nowMonoMs = nowMonoMs)
            } else {
                recordDemandWithoutReattach(nowMonoMs)
            }
            return
        }
        synchronized(stateLock) {
            if (!active || !firstFrameReady || !detachSupportedFast || detachedFast) return
            lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
            cancelPendingLocked()
            scheduleIdleCheckIfEligibleLocked(nowMonoMs)
        }
    }

    /**
     * Evaluates whether the idle grace period has elapsed without resetting [lastDemandMonoMs].
     * Called by scheduled timers and by idle pump heartbeats.
     * Returns `true` if the surface transitioned from attached -> detached on this call.
     */
    fun evaluateIdleDetachIfDue(nowMonoMs: Long = clockMs()): Boolean {
        return transitionLock.withLock {
            val checkStartDemand: Long
            synchronized(stateLock) {
                if (!active || !firstFrameReady || !detachSupportedFast || detachedFast) {
                    return@withLock false
                }
                if (isBusy()) {
                    lastDemandMonoMs = maxOf(lastDemandMonoMs, nowMonoMs)
                    cancelPendingLocked()
                    return@withLock false
                }
                val elapsed = (nowMonoMs - lastDemandMonoMs).coerceAtLeast(0L)
                if (elapsed < idleGraceMs) {
                    val remaining = idleGraceMs - elapsed
                    scheduleCheckLocked(remaining)
                    return@withLock false
                }
                checkStartDemand = lastDemandMonoMs
                cancelPendingLocked()
            }

            val detachedOk = runCatching { onDetach() }.getOrDefault(false)
            if (!detachedOk) {
                synchronized(stateLock) {
                    detachSupportedFast = false
                    detachedFast = false
                }
                return@withLock false
            }

            val raceNeedReattach = synchronized(stateLock) {
                if (!active) {
                    detachedFast = false
                    reattachPendingFast = false
                    false
                } else if (isBusy() || lastDemandMonoMs > checkStartDemand) {
                    detachedFast = true
                    reattachPendingFast = true
                    true
                } else {
                    detachedFast = true
                    reattachPendingFast = false
                    false
                }
            }
            if (raceNeedReattach) {
                val reattached = runCatching { onReattach(true) }.getOrDefault(false)
                synchronized(stateLock) {
                    if (reattached) {
                        detachedFast = false
                        reattachPendingFast = false
                    } else {
                        // Keep detachedFast=true so subsequent demand retries reattach cleanly.
                        detachSupportedFast = false
                        if (active) {
                            detachedFast = true
                            reattachPendingFast = true
                        } else {
                            detachedFast = false
                            reattachPendingFast = false
                        }
                    }
                }
                return@withLock false
            }
            true
        }
    }

    private fun scheduleIdleCheckIfEligibleLocked(nowMonoMs: Long) {
        if (!active || !firstFrameReady || !detachSupportedFast || detachedFast) return
        if (isBusy()) return
        if (pendingCheck != null) return
        val elapsed = (nowMonoMs - lastDemandMonoMs).coerceAtLeast(0L)
        val delay = (idleGraceMs - elapsed).coerceAtLeast(0L)
        scheduleCheckLocked(delay)
    }

    private fun scheduleCheckLocked(delayMs: Long) {
        cancelPendingLocked()
        val task = object : Runnable {
            override fun run() {
                synchronized(stateLock) {
                    if (pendingCheck !== this) return
                    pendingCheck = null
                }
                evaluateIdleDetachIfDue(clockMs())
            }
        }
        pendingCheck = task
        scheduleCheck(delayMs, task)
    }

    private fun cancelPendingLocked() {
        val pending = pendingCheck ?: return
        pendingCheck = null
        cancelCheck(pending)
    }
}
