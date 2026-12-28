package io.github.heptagon196.fgaa

import android.content.Context
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.HardwareBuffer
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.display.VirtualDisplayConfig
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.view.Display
import android.view.Surface
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Caller holds frameLock for offer, consume and close. Status only reads pending. */
internal class LatestMirrorImage<T : AutoCloseable> : AutoCloseable {
    @Volatile private var image: T? = null
    val pending: Boolean get() = image != null

    fun offer(next: T) {
        val old = image
        image = next
        old?.close()
    }

    fun <R> consume(convert: (T) -> R): R? {
        val current = image ?: return null
        image = null
        return current.use(convert)
    }

    override fun close() {
        consume { }
    }
}

/** Capture tier active on the default display inside LocalShizukuService. */
enum class LocalShizukuCaptureTier(val code: Int) {
    NONE(0),
    MIRROR_SURFACE(1),
    SYSTEM_SCREEN_CAPTURE(2),
    SCREENCAP_RAW(3),
    ;

    companion object {
        fun fromCode(code: Int): LocalShizukuCaptureTier =
            entries.firstOrNull { it.code == code } ?: NONE
    }
}

/** Single grabbed BGR frame from a default-display capture tier. */
data class GrabbedFrame(
    val width: Int,
    val height: Int,
    val bgr: ByteArray,
    val isSecureBlocked: Boolean = false,
)

/** Thrown when the default display currently shows FLAG_SECURE protected content. */
class SecureSurfaceException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)

/**
 * Thrown by an already-initialized event-driven capture driver (Tier 1 [LocalShizukuCaptureTier.MIRROR_SURFACE])
 * when no new compositor frame has arrived since the last consumed image (for example on a static screen
 * immediately after `FLAG_SECURE` clears). This is not a driver failure and must not increment
 * [LocalCaptureTierOrchestrator]'s consecutive failure count or trigger Tier 2 fallback.
 */
internal class NoNewMirrorFrameException(message: String) : IllegalStateException(message)

/**
 * Pure JVM-testable acquisition channel for event-driven Tier 1 [LocalShizukuCaptureTier.MIRROR_SURFACE]:
 * - Before the first frame has been delivered, [acquire] waits up to [firstFrameTimeoutMs] and throws
 *   a degrading [IllegalStateException] on timeout so startup falls back to Tier 2.
 * - Once the first frame has been delivered and the channel stays active, a subsequent [acquire] with
 *   no pending image waits up to [postStartupWaitMs] and throws non-degrading [NoNewMirrorFrameException]
 *   instead of burning the Tier 1 failure budget.
 */
internal class MirrorFrameChannel<T : AutoCloseable>(
    private val firstFrameTimeoutMs: Long = 2500L,
    private val postStartupWaitMs: Long = 80L,
) : AutoCloseable {
    private val lock = ReentrantLock()
    private val frameAvailable = lock.newCondition()
    private val latest = LatestMirrorImage<T>()
    @Volatile private var active = false
    @Volatile private var firstFrameDelivered = false

    val pending: Boolean get() = latest.pending
    val hasDeliveredFirstFrame: Boolean get() = firstFrameDelivered

    fun open() = lock.withLock {
        latest.close()
        firstFrameDelivered = false
        active = true
        frameAvailable.signalAll()
    }

    fun offer(image: T): Boolean = lock.withLock {
        if (!active) {
            runCatching { image.close() }
            return@withLock false
        }
        latest.offer(image)
        frameAvailable.signalAll()
        true
    }

    fun <R : Any> acquire(convert: (T) -> R): R = lock.withLock {
        if (!active) {
            throw IllegalStateException("Tier 1 mirror capture is not active")
        }
        val waitMs = if (firstFrameDelivered) postStartupWaitMs else firstFrameTimeoutMs
        if (!latest.pending && waitMs > 0L) {
            var remainingNs = TimeUnit.MILLISECONDS.toNanos(waitMs)
            while (active && !latest.pending && remainingNs > 0L) {
                try {
                    remainingNs = frameAvailable.awaitNanos(remainingNs)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
        }
        if (!active) {
            throw IllegalStateException("Tier 1 mirror capture was released")
        }
        val converted = latest.consume(convert)
        if (converted != null) {
            firstFrameDelivered = true
            return@withLock converted
        }
        if (firstFrameDelivered) {
            throw NoNewMirrorFrameException("No new Tier 1 mirror frame available yet")
        }
        throw IllegalStateException("Timed out waiting for Tier 1 mirror first frame")
    }

    override fun close() = lock.withLock {
        active = false
        firstFrameDelivered = false
        latest.close()
        frameAvailable.signalAll()
    }
}

/** Pure driver contract so Tier 1 -> 2 -> 3 fallback and cleanup are unit-testable on the JVM. */
internal interface DefaultDisplayTierDriver {
    val tier: LocalShizukuCaptureTier
    val isEventDriven: Boolean
    val prefersPhysicalDimensions: Boolean get() = false
    fun start(width: Int, height: Int, densityDpi: Int, rotation: Int)
    fun startScaled(
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        densityDpi: Int,
        rotation: Int,
    ) {
        if (prefersPhysicalDimensions) {
            start(displayWidth, displayHeight, densityDpi, rotation)
        } else {
            start(captureWidth, captureHeight, densityDpi, rotation)
        }
    }
    fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame
    fun release()
}

/** Result of initializing a default-display grabber tier with validated first frame. */
internal data class TierActivationResult(
    val tier: LocalShizukuCaptureTier,
    val firstFrame: GrabbedFrame,
    val fallbackReasons: List<String>,
)

/**
 * Pure tier fallback orchestrator:
 * - Supports preferredTier = 0 (auto Tier 1 -> 2 -> 3) or pinned 1/2/3.
 * - Always releases temporary resources before advancing to the next tier.
 * - Validates first frame (non-null, matching dimensions, valid BGR byte length) before accepting a tier.
 * - Surfaces FLAG_SECURE [SecureSurfaceException] directly without entering a fallback loop.
 * - Never reports pseudo-success when all candidate tiers fail.
 */
internal class LocalCaptureTierOrchestrator(
    private val drivers: List<DefaultDisplayTierDriver>,
) {
    var activeDriver: DefaultDisplayTierDriver? = null
        private set
    var activeTier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.NONE
        private set
    private var preferredTierCode: Int = 0
    private var consecutiveFailures: Int = 0
    internal val consecutiveFailureCount: Int get() = consecutiveFailures
    private var currentCaptureWidth: Int = 0
    private var currentCaptureHeight: Int = 0
    private var currentDisplayWidth: Int = 0
    private var currentDisplayHeight: Int = 0
    private var currentDensityDpi: Int = 0
    private var currentRotation: Int = 0

    fun start(preferredTier: Int, width: Int, height: Int, densityDpi: Int, rotation: Int): TierActivationResult =
        start(
            preferredTier = preferredTier,
            captureWidth = width,
            captureHeight = height,
            displayWidth = width,
            displayHeight = height,
            densityDpi = densityDpi,
            rotation = rotation,
        )

    fun start(
        preferredTier: Int,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        densityDpi: Int,
        rotation: Int,
    ): TierActivationResult {
        require(VirtualFrame.validDimensions(captureWidth, captureHeight)) {
            "Invalid capture dimensions: ${captureWidth}x${captureHeight}"
        }
        require(VirtualFrame.validDimensions(displayWidth, displayHeight)) {
            "Invalid display dimensions: ${displayWidth}x${displayHeight}"
        }
        release()
        preferredTierCode = preferredTier
        currentCaptureWidth = captureWidth
        currentCaptureHeight = captureHeight
        currentDisplayWidth = displayWidth
        currentDisplayHeight = displayHeight
        currentDensityDpi = densityDpi
        currentRotation = rotation
        return activateCandidates(
            candidates = resolveCandidates(preferredTier),
            captureWidth = captureWidth,
            captureHeight = captureHeight,
            displayWidth = displayWidth,
            displayHeight = displayHeight,
            densityDpi = densityDpi,
            rotation = rotation,
        )
    }

    fun captureNextFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
        val current = activeDriver ?: throw IllegalStateException("Default display capture is not active")
        try {
            val frame = current.captureFrame(expectedWidth, expectedHeight)
            validateFrame(frame, expectedWidth, expectedHeight)
            consecutiveFailures = 0
            return frame
        } catch (secure: SecureSurfaceException) {
            // Protected content (banking/password screen): never serve a stale frame and never fallback-loop.
            throw secure
        } catch (noNewFrame: NoNewMirrorFrameException) {
            // Event-driven Tier 1 mirror is already initialized and healthy, just waiting for the next
            // compositor update (e.g. static screen after FLAG_SECURE clears): never degrade to Tier 2.
            throw noNewFrame
        } catch (failure: Throwable) {
            consecutiveFailures++
            if (preferredTierCode == 0 && consecutiveFailures >= MAX_CONSECUTIVE_FAILURES_BEFORE_FALLBACK) {
                val lowerCandidates = drivers.filter { it.tier.code > current.tier.code }
                if (lowerCandidates.isNotEmpty()) {
                    releaseCurrentDriver()
                    val activated = activateCandidates(
                        candidates = lowerCandidates,
                        captureWidth = expectedWidth,
                        captureHeight = expectedHeight,
                        displayWidth = currentDisplayWidth.takeIf { it > 0 } ?: expectedWidth,
                        displayHeight = currentDisplayHeight.takeIf { it > 0 } ?: expectedHeight,
                        densityDpi = currentDensityDpi.coerceAtLeast(160),
                        rotation = currentRotation,
                    )
                    consecutiveFailures = 0
                    return activated.firstFrame
                }
            }
            if (failure is IllegalStateException) throw failure
            throw IllegalStateException(
                "Capture failed on ${current.tier.name}: ${failure.message ?: failure.javaClass.simpleName}",
                failure,
            )
        }
    }

    fun release() {
        releaseCurrentDriver()
        activeTier = LocalShizukuCaptureTier.NONE
        consecutiveFailures = 0
    }

    private fun releaseCurrentDriver() {
        val previous = activeDriver
        activeDriver = null
        if (previous != null) {
            runCatching { previous.release() }
        }
    }

    private fun resolveCandidates(preferredTier: Int): List<DefaultDisplayTierDriver> = when (preferredTier) {
        0 -> drivers.sortedBy { it.tier.code }
        1, 2, 3 -> {
            val target = LocalShizukuCaptureTier.fromCode(preferredTier)
            drivers.filter { it.tier == target }.also {
                require(it.isNotEmpty()) { "Requested capture tier $preferredTier is unavailable" }
            }
        }
        else -> throw IllegalArgumentException("Unsupported preferredTier: $preferredTier")
    }

    private fun activateCandidates(
        candidates: List<DefaultDisplayTierDriver>,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        densityDpi: Int,
        rotation: Int,
    ): TierActivationResult {
        val failures = mutableListOf<String>()
        for (driver in candidates) {
            try {
                val targetW = if (driver.prefersPhysicalDimensions) displayWidth else captureWidth
                val targetH = if (driver.prefersPhysicalDimensions) displayHeight else captureHeight
                driver.startScaled(
                    captureWidth = captureWidth,
                    captureHeight = captureHeight,
                    displayWidth = displayWidth,
                    displayHeight = displayHeight,
                    densityDpi = densityDpi,
                    rotation = rotation,
                )
                val firstFrame = driver.captureFrame(targetW, targetH)
                val acceptedW: Int
                val acceptedH: Int
                if (driver.tier == LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE &&
                    firstFrame.width == displayWidth &&
                    firstFrame.height == displayHeight &&
                    (displayWidth != targetW || displayHeight != targetH)
                ) {
                    // Some OEMs ignore ScreenCapture.DisplayCaptureArgs.Builder.setSize and return physical dims.
                    acceptedW = displayWidth
                    acceptedH = displayHeight
                } else {
                    acceptedW = targetW
                    acceptedH = targetH
                }
                validateFrame(firstFrame, acceptedW, acceptedH)
                activeDriver = driver
                activeTier = driver.tier
                consecutiveFailures = 0
                return TierActivationResult(
                    tier = driver.tier,
                    firstFrame = firstFrame,
                    fallbackReasons = failures.toList(),
                )
            } catch (secure: SecureSurfaceException) {
                runCatching { driver.release() }
                throw secure
            } catch (failure: Throwable) {
                runCatching { driver.release() }
                val detail = "${driver.tier.name}: ${failure.javaClass.simpleName}: ${failure.message.orEmpty()}".trim()
                failures.add(detail)
            }
        }
        activeDriver = null
        activeTier = LocalShizukuCaptureTier.NONE
        throw IllegalStateException(
            "All default-display capture tiers failed: ${failures.joinToString(" | ")}",
        )
    }

    companion object {
        internal const val MAX_CONSECUTIVE_FAILURES_BEFORE_FALLBACK = 3

        internal fun validateFrame(frame: GrabbedFrame?, expectedWidth: Int, expectedHeight: Int) {
            checkNotNull(frame) { "Capture returned null frame" }
            if (frame.isSecureBlocked) {
                throw SecureSurfaceException("FLAG_SECURE protected screen cannot be captured")
            }
            check(frame.width == expectedWidth && frame.height == expectedHeight) {
                "Frame dimensions ${frame.width}x${frame.height} do not match display ${expectedWidth}x${expectedHeight}"
            }
            check(VirtualFrame.validDimensions(frame.width, frame.height)) {
                "Invalid captured frame dimensions ${frame.width}x${frame.height}"
            }
            val expectedBytes = expectedWidth.toLong() * expectedHeight * 3L
            check(frame.bgr.size.toLong() == expectedBytes) {
                "Invalid BGR frame byte length: ${frame.bgr.size} (expected $expectedBytes)"
            }
        }
    }
}

/**
 * Android default-display 3-tier grabber running inside Shizuku UserService (shell UID 2000 / root UID 0):
 * - Tier 1 (Surface-direct): Mirror default display straight into App-process ImageReader Surface at ~720p.
 * - Tier 1 (Pipe fallback): Mirror default display onto Shizuku ImageReader (listener unregistered after frame 1).
 * - Tier 2: System single-frame ScreenCapture.captureDisplay (API 34+) / SurfaceControl.captureDisplay/screenshot.
 * - Tier 3: Raw `/system/bin/screencap` (without `-p`, parsed via CapturePixels.parseRawScreencap with buffer reuse).
 */
internal class DefaultDisplayGrabber(
    private val context: Context,
    private val workerHandler: Handler,
    private val takeSpare: () -> ByteArray?,
) {
    private val mirror = MirrorSurfaceDriver(context, workerHandler, takeSpare)
    val mirrorPending: Boolean get() = mirror.pending

    private val orchestrator = LocalCaptureTierOrchestrator(
        listOf(
            mirror,
            SystemScreenCaptureDriver(takeSpare),
            ScreencapRawDriver(takeSpare),
        ),
    )

    @Volatile private var externalMirrorActive = false

    val activeTier: LocalShizukuCaptureTier
        get() = if (externalMirrorActive) LocalShizukuCaptureTier.MIRROR_SURFACE else orchestrator.activeTier
    val isEventDriven: Boolean
        get() = externalMirrorActive || orchestrator.activeDriver?.isEventDriven == true
    val appliedMirrorRefreshRateHz: Float
        get() = mirror.appliedRefreshRateHz

    /**
     * Mirrors the default display directly into an App-owned [Surface] at recognition-scaled
     * [captureWidth] x [captureHeight] (zero Shizuku ImageReader, zero BGR pipe, zero 30-60 Hz wakeups).
     */
    fun startExternalMirror(
        surface: Surface,
        displayWidth: Int,
        displayHeight: Int,
        captureWidth: Int,
        captureHeight: Int,
        densityDpi: Int,
    ) {
        release()
        mirror.startExternalSurface(
            surface = surface,
            displayWidth = displayWidth,
            displayHeight = displayHeight,
            captureWidth = captureWidth,
            captureHeight = captureHeight,
            densityDpi = densityDpi,
        )
        externalMirrorActive = true
    }

    /**
     * Detaches (`surface = null`, releasing the mirror VirtualDisplay and old Binder Surface) or
     * re-attaches (`surface != null`, recreating the mirror VirtualDisplay with `displayIdToMirror=0`
     * + 12 Hz and adopting the incoming Binder Surface). Always releases [surface] if not adopted.
     */
    fun setExternalMirrorSurface(surface: Surface?): Boolean {
        if (!externalMirrorActive) {
            runCatching { surface?.release() }
            return false
        }
        return mirror.setExternalSurface(surface)
    }

    /**
     * Detaches (`attached = false`, releasing the mirror VirtualDisplay while keeping ImageReader alive)
     * or re-attaches (`attached = true`, recreating the mirror VirtualDisplay with `displayIdToMirror=0`
     * + 12 Hz onto the existing ImageReader Surface and waiting for frame 1).
     */
    fun setPipeMirrorSurfaceAttached(attached: Boolean): Boolean {
        if (externalMirrorActive || orchestrator.activeTier != LocalShizukuCaptureTier.MIRROR_SURFACE) return false
        return mirror.setPipeSurfaceAttached(attached)
    }

    fun start(
        preferredTier: Int,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        densityDpi: Int,
        rotation: Int,
    ): TierActivationResult {
        release()
        return orchestrator.start(
            preferredTier = preferredTier,
            captureWidth = captureWidth,
            captureHeight = captureHeight,
            displayWidth = displayWidth,
            displayHeight = displayHeight,
            densityDpi = densityDpi,
            rotation = rotation,
        )
    }

    fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame =
        orchestrator.captureNextFrame(expectedWidth, expectedHeight)

    fun release() {
        externalMirrorActive = false
        runCatching { mirror.release() }
        orchestrator.release()
    }

    private sealed interface MirrorDisplayHandle {
        data class Virtual(val display: VirtualDisplay) : MirrorDisplayHandle
        data class SurfaceControlDisplay(val token: IBinder) : MirrorDisplayHandle
    }

    /**
     * Tier 1: Mirror default display (displayId = 0) into either an App-owned [Surface] (Surface-direct)
     * or a Shizuku-side [ImageReader] (pipe fallback, with listener unregistered right after frame 1).
     *
     * Idle detach releases the mirror display handle (and any Binder-unparceled external Surface) via
     * [displaySlot], and on-demand reattach recreates a fresh `displayIdToMirror=0` / 12 Hz display so
     * Android 16 never loses Display 0 mirroring or leaks `Surface` CloseGuards.
     */
    private class MirrorSurfaceDriver(
        private val context: Context,
        private val workerHandler: Handler,
        private val takeSpare: () -> ByteArray?,
    ) : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.MIRROR_SURFACE
        override val isEventDriven: Boolean = true

        private val readerLock = Any()
        @Volatile private var reader: ImageReader? = null
        private var firstFrameLatch: CountDownLatch? = null
        @Volatile private var firstFrameDelivered = false
        @Volatile private var listenerActive = false
        @Volatile var appliedRefreshRateHz: Float = 0f
            private set

        private val displaySlot = ShizukuMirrorDisplaySlot<MirrorDisplayHandle, Surface>(
            createDisplay = { spec, surface -> createMirrorDisplayHandle(spec, surface) },
            releaseDisplay = { handle -> releaseMirrorDisplayHandle(handle) },
            releaseOwnedSurface = { surface -> runCatching { surface.release() } },
        )

        // When listener is unregistered after frame 1, callers pull lazily via acquireLatestImage()
        // (and receive NoNewMirrorFrameException when compositor produced no update).
        val pending: Boolean get() = !firstFrameDelivered || listenerActive

        /**
         * Takes ownership of a non-null Binder-unparceled [surface]: releases it on error/invalidity,
         * or stores it in [displaySlot] to be deterministically released upon detach/replace/release.
         */
        @android.annotation.SuppressLint("BlockedPrivateApi")
        fun setExternalSurface(surface: Surface?): Boolean = synchronized(readerLock) {
            if (surface == null) {
                displaySlot.detach()
            } else {
                if (!surface.isValid) {
                    runCatching { surface.release() }
                    throw IllegalArgumentException("External mirror Surface is not valid")
                }
                displaySlot.reattachExternal(surface)
            }
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        fun setPipeSurfaceAttached(attached: Boolean): Boolean {
            var latch: CountDownLatch? = null
            var targetReader: ImageReader? = null
            val applied = synchronized(readerLock) {
                val activeReader = reader ?: return@synchronized false
                targetReader = activeReader
                if (attached) {
                    // Drain any pre-detach buffered image so both ImageReader slots are free and
                    // the latch strictly signals a freshly composited post-recreate frame.
                    runCatching { activeReader.acquireLatestImage()?.close() }
                    val waitLatch = CountDownLatch(1)
                    latch = waitLatch
                    runCatching {
                        activeReader.setOnImageAvailableListener(
                            { source ->
                                waitLatch.countDown()
                                runCatching { source.setOnImageAvailableListener(null, null) }
                            },
                            workerHandler,
                        )
                    }
                    try {
                        val ok = displaySlot.reattachPipe(activeReader.surface)
                        if (!ok) {
                            runCatching { activeReader.setOnImageAvailableListener(null, null) }
                            latch = null
                        }
                        ok
                    } catch (error: Throwable) {
                        runCatching { activeReader.setOnImageAvailableListener(null, null) }
                        latch = null
                        throw error
                    }
                } else {
                    runCatching { activeReader.setOnImageAvailableListener(null, null) }
                    displaySlot.detach()
                }
            }
            val waitLatch = latch
            if (applied && waitLatch != null) {
                val arrived = runCatching {
                    waitLatch.await(MirrorVirtualDisplayPolicy.REATTACH_FRAME_WAIT_MS, TimeUnit.MILLISECONDS)
                }.getOrDefault(false)
                if (!arrived) {
                    synchronized(readerLock) {
                        val activeReader = reader
                        if (activeReader != null && activeReader === targetReader) {
                            runCatching { activeReader.setOnImageAvailableListener(null, null) }
                        }
                    }
                }
            }
            return applied
        }

        private fun releaseMirrorDisplayHandle(handle: MirrorDisplayHandle) {
            when (handle) {
                is MirrorDisplayHandle.Virtual -> {
                    runCatching { handle.display.surface = null }
                    runCatching { handle.display.release() }
                }
                is MirrorDisplayHandle.SurfaceControlDisplay -> {
                    runCatching {
                        val scClass = Class.forName("android.view.SurfaceControl")
                        scClass.getMethod("destroyDisplay", IBinder::class.java).invoke(null, handle.token)
                    }
                }
            }
        }

        /**
         * Starts a Surface-direct mirror and takes ownership of the Binder-unparceled [surface]
         * (releasing it immediately on validation/start failure, or upon detach/replace/release).
         */
        @android.annotation.SuppressLint("WrongConstant", "BlockedPrivateApi")
        fun startExternalSurface(
            surface: Surface,
            displayWidth: Int,
            displayHeight: Int,
            captureWidth: Int,
            captureHeight: Int,
            densityDpi: Int,
        ) {
            release()
            if (!surface.isValid) {
                runCatching { surface.release() }
                throw IllegalArgumentException("External mirror Surface is not valid")
            }
            val spec = MirrorDisplaySpec(
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                captureWidth = captureWidth,
                captureHeight = captureHeight,
                densityDpi = densityDpi,
                externalSurfaceMode = true,
            )
            try {
                synchronized(readerLock) {
                    displaySlot.startExternal(spec, surface)
                }
            } catch (error: Throwable) {
                release()
                throw error
            }
        }

        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
            startScaled(
                captureWidth = width,
                captureHeight = height,
                displayWidth = width,
                displayHeight = height,
                densityDpi = densityDpi,
                rotation = rotation,
            )
        }

        @android.annotation.SuppressLint("WrongConstant", "BlockedPrivateApi")
        override fun startScaled(
            captureWidth: Int,
            captureHeight: Int,
            displayWidth: Int,
            displayHeight: Int,
            densityDpi: Int,
            rotation: Int,
        ) {
            release()
            val latch = CountDownLatch(1)
            firstFrameLatch = latch
            firstFrameDelivered = false
            listenerActive = true
            // maxImages = 2 (1 consumer + 1 producer); listener unregisters immediately after frame 1.
            val images = ImageReader.newInstance(captureWidth, captureHeight, PixelFormat.RGBA_8888, 2)
            reader = images
            images.setOnImageAvailableListener({ source ->
                latch.countDown()
                listenerActive = false
                // Unregister after the very first frame to eliminate 30-60 Hz wakeups completely.
                runCatching { source.setOnImageAvailableListener(null, null) }
            }, workerHandler)

            val spec = MirrorDisplaySpec(
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                captureWidth = captureWidth,
                captureHeight = captureHeight,
                densityDpi = densityDpi,
                externalSurfaceMode = false,
            )
            try {
                synchronized(readerLock) {
                    displaySlot.startPipe(spec, images.surface)
                }
            } catch (error: Throwable) {
                release()
                throw error
            }
        }

        @android.annotation.SuppressLint("WrongConstant", "BlockedPrivateApi")
        private fun createMirrorDisplayHandle(
            spec: MirrorDisplaySpec,
            surface: Surface,
        ): MirrorDisplayHandle {
            return if (Build.VERSION.SDK_INT >= 34) {
                try {
                    startDisplayManagerMirror(spec.captureWidth, spec.captureHeight, spec.densityDpi, surface)
                } catch (dmError: Throwable) {
                    android.util.Log.w("FGAA", "API 34+ DisplayManager mirror failed, trying static/SurfaceControl", dmError)
                    try {
                        startStaticDisplayManagerMirror(spec.captureWidth, spec.captureHeight, surface)
                    } catch (staticErr: Throwable) {
                        dmError.addSuppressed(staticErr)
                        startSurfaceControlMirror(
                            spec.displayWidth,
                            spec.displayHeight,
                            spec.captureWidth,
                            spec.captureHeight,
                            surface,
                        )
                    }
                }
            } else {
                try {
                    startSurfaceControlMirror(
                        spec.displayWidth,
                        spec.displayHeight,
                        spec.captureWidth,
                        spec.captureHeight,
                        surface,
                    )
                } catch (scError: Throwable) {
                    android.util.Log.w("FGAA", "SurfaceControl mirror failed, trying DisplayManager auto-mirror", scError)
                    try {
                        startDisplayManagerMirror(spec.captureWidth, spec.captureHeight, spec.densityDpi, surface)
                    } catch (dmError: Throwable) {
                        scError.addSuppressed(dmError)
                        startStaticDisplayManagerMirror(spec.captureWidth, spec.captureHeight, surface)
                    }
                }
            }
        }

        @android.annotation.SuppressLint("WrongConstant")
        private fun startDisplayManagerMirror(
            captureWidth: Int,
            captureHeight: Int,
            densityDpi: Int,
            surface: Surface,
        ): MirrorDisplayHandle {
            val shellContext = context.createPackageContext("com.android.shell", 0)
            val manager = DisplayManager::class.java.getDeclaredConstructor(Context::class.java).newInstance(shellContext)
            // DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR = 16
            val flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR
            val clampedDpi = densityDpi.coerceIn(120, 640)
            val targetHz = MirrorVirtualDisplayPolicy.targetRefreshRateHz(Build.VERSION.SDK_INT)
            val vd: VirtualDisplay? = if (Build.VERSION.SDK_INT >= 34 && targetHz > 0f) {
                val builder = VirtualDisplayConfig.Builder(
                    "FGAA local mirror",
                    captureWidth,
                    captureHeight,
                    clampedDpi,
                )
                    .setFlags(flags)
                    .setSurface(surface)
                    .setRequestedRefreshRate(targetHz)
                runCatching {
                    VirtualDisplayConfig.Builder::class.java
                        .getMethod("setDisplayIdToMirror", Int::class.javaPrimitiveType)
                        .invoke(builder, Display.DEFAULT_DISPLAY)
                }
                val config = builder.build()
                val configured = runCatching { manager.createVirtualDisplay(config) }
                    .onFailure { error ->
                        android.util.Log.w(
                            "FGAA",
                            "DisplayManager.createVirtualDisplay(VirtualDisplayConfig) failed; falling back to legacy overload",
                            error,
                        )
                    }
                    .getOrNull()
                if (configured != null) {
                    appliedRefreshRateHz = targetHz
                    configured
                } else {
                    appliedRefreshRateHz = 0f
                    manager.createVirtualDisplay(
                        "FGAA local mirror",
                        captureWidth,
                        captureHeight,
                        clampedDpi,
                        surface,
                        flags,
                    )
                }
            } else {
                appliedRefreshRateHz = 0f
                manager.createVirtualDisplay(
                    "FGAA local mirror",
                    captureWidth,
                    captureHeight,
                    clampedDpi,
                    surface,
                    flags,
                )
            }
            val created = vd ?: throw IllegalStateException("DisplayManager returned null mirror VirtualDisplay")
            return MirrorDisplayHandle.Virtual(created)
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun startStaticDisplayManagerMirror(
            captureWidth: Int,
            captureHeight: Int,
            surface: Surface,
        ): MirrorDisplayHandle {
            val createVirtualDisplay = DisplayManager::class.java.getMethod(
                "createVirtualDisplay",
                String::class.java,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Surface::class.java,
            )
            val vd = createVirtualDisplay.invoke(
                null,
                "FGAA local mirror",
                captureWidth,
                captureHeight,
                Display.DEFAULT_DISPLAY,
                surface,
            ) as? VirtualDisplay
                ?: throw IllegalStateException("DisplayManager.createVirtualDisplay static returned null")
            appliedRefreshRateHz = 0f
            return MirrorDisplayHandle.Virtual(vd)
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun startSurfaceControlMirror(
            displayWidth: Int,
            displayHeight: Int,
            captureWidth: Int,
            captureHeight: Int,
            surface: Surface,
        ): MirrorDisplayHandle {
            val scClass = Class.forName("android.view.SurfaceControl")
            val secure = Build.VERSION.SDK_INT < Build.VERSION_CODES.S
            val createDisplay = scClass.getMethod("createDisplay", String::class.java, Boolean::class.javaPrimitiveType)
            val displayToken = createDisplay.invoke(null, "FGAA local mirror", secure) as? IBinder
                ?: throw IllegalStateException("SurfaceControl.createDisplay returned null token")

            try {
                val openTransaction = scClass.getMethod("openTransaction")
                val closeTransaction = scClass.getMethod("closeTransaction")
                val setDisplaySurface = scClass.getMethod("setDisplaySurface", IBinder::class.java, Surface::class.java)
                val setDisplayProjection = scClass.getMethod(
                    "setDisplayProjection",
                    IBinder::class.java,
                    Int::class.javaPrimitiveType,
                    Rect::class.java,
                    Rect::class.java,
                )
                val setDisplayLayerStack = scClass.getMethod(
                    "setDisplayLayerStack",
                    IBinder::class.java,
                    Int::class.javaPrimitiveType,
                )

                val layerStack = readDefaultLayerStack()
                val sourceBounds = Rect(0, 0, displayWidth, displayHeight)
                val targetBounds = Rect(0, 0, captureWidth, captureHeight)
                openTransaction.invoke(null)
                try {
                    setDisplaySurface.invoke(null, displayToken, surface)
                    setDisplayProjection.invoke(null, displayToken, 0, sourceBounds, targetBounds)
                    setDisplayLayerStack.invoke(null, displayToken, layerStack)
                } finally {
                    closeTransaction.invoke(null)
                }
            } catch (error: Throwable) {
                runCatching { scClass.getMethod("destroyDisplay", IBinder::class.java).invoke(null, displayToken) }
                throw error
            }
            appliedRefreshRateHz = 0f
            return MirrorDisplayHandle.SurfaceControlDisplay(displayToken)
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun readDefaultLayerStack(): Int = runCatching {
            val dmg = Class.forName("android.hardware.display.DisplayManagerGlobal")
            val instance = dmg.getMethod("getInstance").invoke(null)
            val info = dmg.getMethod("getDisplayInfo", Int::class.javaPrimitiveType)
                .invoke(instance, Display.DEFAULT_DISPLAY)
            info?.javaClass?.getDeclaredField("layerStack")?.getInt(info) ?: 0
        }.getOrDefault(0)

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
            val latch = firstFrameLatch
            if (!firstFrameDelivered && latch != null) {
                val immediate = acquireOnDemandLocked()
                if (immediate != null) return immediate
                if (!latch.await(FIRST_FRAME_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    throw IllegalStateException("Timed out waiting for Tier 1 mirror first frame")
                }
            }
            val grabbed = acquireOnDemandLocked()
            if (grabbed != null) return grabbed
            if (firstFrameDelivered) {
                throw NoNewMirrorFrameException("No new Tier 1 mirror frame available yet")
            }
            throw IllegalStateException("Timed out waiting for Tier 1 mirror first frame")
        }

        private fun acquireOnDemandLocked(): GrabbedFrame? = synchronized(readerLock) {
            val source = reader ?: throw IllegalStateException("Tier 1 mirror capture is not active")
            val image = source.acquireLatestImage() ?: return@synchronized null
            image.use { img ->
                val plane = img.planes[0]
                val bgr = CapturePixels.bgr(
                    plane.buffer,
                    img.width,
                    img.height,
                    plane.rowStride,
                    plane.pixelStride,
                    takeSpare(),
                )
                firstFrameDelivered = true
                GrabbedFrame(img.width, img.height, bgr)
            }
        }

        override fun release() {
            val oldReader: ImageReader?
            firstFrameLatch?.countDown()
            synchronized(readerLock) {
                oldReader = reader
                reader = null
                firstFrameLatch = null
                firstFrameDelivered = false
                listenerActive = false
                appliedRefreshRateHz = 0f
                runCatching { oldReader?.setOnImageAvailableListener(null, null) }
                // Release mirror display handle (VirtualDisplay/SurfaceControl) and any Binder-owned
                // external Surface BEFORE closing ImageReader so SurfaceFlinger never composites into
                // an abandoned BufferQueue.
                displaySlot.releaseAll()
                runCatching { oldReader?.close() }
            }
        }

        companion object {
            private const val FIRST_FRAME_TIMEOUT_MS = 2_500L
        }
    }

    /**
     * Tier 2: System single-frame capture via ScreenCapture.captureDisplay (API 34+) or
     * SurfaceControl.captureDisplay / screenshot (API 26-33).
     * Uses a 64-row ARGB strip buffer (~400 KiB) instead of retaining a 10.37 MiB full-frame IntArray.
     */
    private class SystemScreenCaptureDriver(private val takeSpare: () -> ByteArray?) : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE
        override val isEventDriven: Boolean = false
        private var displayToken: IBinder? = null
        private var argbStrip = IntArray(0)

        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
            displayToken = resolveInternalDisplayToken()
        }

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
            val token = displayToken ?: resolveInternalDisplayToken().also { displayToken = it }
            val bitmap = try {
                if (Build.VERSION.SDK_INT >= 34) {
                    captureViaAndroid14ScreenCapture(token, expectedWidth, expectedHeight)
                } else {
                    captureViaSurfaceControl(token, expectedWidth, expectedHeight)
                }
            } catch (error: Throwable) {
                val unwrapped = unwrapInvocationException(error)
                if (isSecureError(unwrapped)) {
                    throw SecureSurfaceException(
                        "FLAG_SECURE protected content blocked Tier 2 capture",
                        unwrapped,
                    )
                }
                throw unwrapped
            }
            return bitmapToGrabbedFrame(bitmap)
        }

        override fun release() {
            displayToken = null
            argbStrip = IntArray(0)
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun resolveInternalDisplayToken(): IBinder {
            runCatching {
                val dc = Class.forName("com.android.server.display.DisplayControl")
                val ids = dc.getMethod("getPhysicalDisplayIds").invoke(null) as? LongArray
                if (ids != null && ids.isNotEmpty()) {
                    val token = dc.getMethod("getPhysicalDisplayToken", Long::class.javaPrimitiveType)
                        .invoke(null, ids[0]) as? IBinder
                    if (token != null) return token
                }
            }
            val sc = Class.forName("android.view.SurfaceControl")
            runCatching {
                val token = sc.getMethod("getInternalDisplayToken").invoke(null) as? IBinder
                if (token != null) return token
            }
            runCatching {
                val ids = sc.getMethod("getPhysicalDisplayIds").invoke(null) as? LongArray
                if (ids != null && ids.isNotEmpty()) {
                    val token = sc.getMethod("getPhysicalDisplayToken", Long::class.javaPrimitiveType)
                        .invoke(null, ids[0]) as? IBinder
                    if (token != null) return token
                }
            }
            val builtIn = sc.getMethod("getBuiltInDisplay", Int::class.javaPrimitiveType)
                .invoke(null, 0) as? IBinder
            return builtIn ?: throw IllegalStateException("Unable to resolve physical default display token")
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun captureViaAndroid14ScreenCapture(token: IBinder, width: Int, height: Int): Bitmap {
            val scClass = Class.forName("android.window.ScreenCapture")
            val argsClass = Class.forName("android.window.ScreenCapture\$DisplayCaptureArgs")
            val builderClass = Class.forName("android.window.ScreenCapture\$DisplayCaptureArgs\$Builder")
            val builder = builderClass.getConstructor(IBinder::class.java).newInstance(token)
            runCatching {
                builderClass.getMethod("setSize", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
                    .invoke(builder, width, height)
            }
            runCatching {
                builderClass.getMethod("setCaptureSecureLayers", Boolean::class.javaPrimitiveType)
                    .invoke(builder, false)
            }
            val args = builderClass.getMethod("build").invoke(builder)
            val bufferObj = scClass.getMethod("captureDisplay", argsClass).invoke(null, args)
                ?: throw IllegalStateException("ScreenCapture.captureDisplay returned null")
            return extractBitmapFromScreenshotBuffer(bufferObj)
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun captureViaSurfaceControl(token: IBinder, width: Int, height: Int): Bitmap {
            val scClass = Class.forName("android.view.SurfaceControl")
            val displayCaptureResult = runCatching {
                val argsClass = Class.forName("android.view.SurfaceControl\$DisplayCaptureArgs")
                val builderClass = Class.forName("android.view.SurfaceControl\$DisplayCaptureArgs\$Builder")
                val builder = builderClass.getConstructor(IBinder::class.java).newInstance(token)
                runCatching {
                    builderClass.getMethod("setSize", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
                        .invoke(builder, width, height)
                }
                val args = builderClass.getMethod("build").invoke(builder)
                val bufferObj = scClass.getMethod("captureDisplay", argsClass).invoke(null, args)
                    ?: throw IllegalStateException("SurfaceControl.captureDisplay returned null")
                extractBitmapFromScreenshotBuffer(bufferObj)
            }
            if (displayCaptureResult.isSuccess) return displayCaptureResult.getOrThrow()

            val rect = Rect(0, 0, width, height)
            val bitmap = scClass.getMethod(
                "screenshot",
                Rect::class.java,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
            ).invoke(null, rect, width, height, 0) as? Bitmap
            return bitmap ?: throw (displayCaptureResult.exceptionOrNull()
                ?: IllegalStateException("SurfaceControl.screenshot returned null"))
        }

        private fun extractBitmapFromScreenshotBuffer(bufferObj: Any): Bitmap {
            val containsSecure = runCatching {
                bufferObj.javaClass.getMethod("containsSecureLayers").invoke(bufferObj) as? Boolean
            }.getOrNull()
            if (containsSecure == true) {
                throw SecureSurfaceException("FLAG_SECURE protected content detected in display capture")
            }
            val asBitmap = runCatching {
                bufferObj.javaClass.getMethod("asBitmap").invoke(bufferObj) as? Bitmap
            }.getOrNull()
            if (asBitmap != null) return asBitmap

            if (Build.VERSION.SDK_INT >= 29) {
                val hw = runCatching {
                    bufferObj.javaClass.getMethod("getHardwareBuffer").invoke(bufferObj) as? HardwareBuffer
                }.getOrNull()
                if (hw != null) {
                    try {
                        val colorSpace = runCatching {
                            bufferObj.javaClass.getMethod("getColorSpace").invoke(bufferObj) as? android.graphics.ColorSpace
                        }.getOrNull()
                        val wrapped = Bitmap.wrapHardwareBuffer(hw, colorSpace)
                        if (wrapped != null) return wrapped
                    } finally {
                        hw.close()
                    }
                }
            }
            throw IllegalStateException("Unable to convert screenshot buffer to Bitmap")
        }

        private fun bitmapToGrabbedFrame(source: Bitmap): GrabbedFrame {
            val software = if (Build.VERSION.SDK_INT >= 26 && source.config == Bitmap.Config.HARDWARE) {
                source.copy(Bitmap.Config.ARGB_8888, false)
                    ?: throw IllegalStateException("Unable to copy hardware screenshot bitmap")
            } else if (source.config != Bitmap.Config.ARGB_8888) {
                source.copy(Bitmap.Config.ARGB_8888, false)
                    ?: throw IllegalStateException("Unable to convert screenshot bitmap to ARGB_8888")
            } else {
                source
            }
            try {
                val w = software.width
                val h = software.height
                val totalBytes = w.toLong() * h * 3L
                require(totalBytes <= Int.MAX_VALUE) { "Bitmap dimensions overflow BGR buffer" }
                val bgr = takeSpare()?.takeIf { it.size == totalBytes.toInt() } ?: ByteArray(totalBytes.toInt())
                val stripRows = STRIP_ROWS.coerceAtMost(h).coerceAtLeast(1)
                val stripPixels = w * stripRows
                if (argbStrip.size != stripPixels) {
                    argbStrip = IntArray(stripPixels)
                }
                var y = 0
                while (y < h) {
                    val rows = (h - y).coerceAtMost(stripRows)
                    software.getPixels(argbStrip, 0, w, 0, y, w, rows)
                    CapturePixels.bgrFromArgbChunk(
                        pixels = argbStrip,
                        count = w * rows,
                        dst = bgr,
                        dstOffset = y * w * 3,
                    )
                    y += rows
                }
                return GrabbedFrame(w, h, bgr)
            } finally {
                if (software !== source) software.recycle()
                source.recycle()
            }
        }

        private fun unwrapInvocationException(error: Throwable): Throwable =
            if (error is java.lang.reflect.InvocationTargetException && error.targetException != null) {
                error.targetException
            } else {
                error
            }

        private fun isSecureError(error: Throwable): Boolean {
            val msg = error.message?.lowercase().orEmpty()
            return error is SecureSurfaceException ||
                msg.contains("flag_secure") ||
                msg.contains("secure layer") ||
                msg.contains("secure display")
        }

        companion object {
            private const val STRIP_ROWS = 64
        }
    }

    /**
     * Tier 3: Raw `/system/bin/screencap` (without `-p`) to avoid PNG encoding overhead.
     * Reuses a single raw stdout buffer and recycled BGR output buffer across frames (C6).
     */
    private class ScreencapRawDriver(private val takeSpare: () -> ByteArray?) : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.SCREENCAP_RAW
        override val isEventDriven: Boolean = false
        override val prefersPhysicalDimensions: Boolean = true

        private var rawBuffer = ByteArray(0)

        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) = Unit

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
            val process = ProcessBuilder("/system/bin/screencap")
                .redirectErrorStream(false)
                .start()
            try {
                val initialCapacity = (expectedWidth * expectedHeight * 4 + 32).coerceAtLeast(65536)
                if (rawBuffer.size < initialCapacity) {
                    rawBuffer = ByteArray(initialCapacity)
                }
                val err = ByteArrayOutputStream()
                val errThread = Thread({
                    runCatching { process.errorStream.copyTo(err) }
                }, "FGAA screencap stderr").apply { start() }
                val maxBytes = 4_194_304 * 4 + 64
                var total = 0
                val input = process.inputStream
                while (true) {
                    if (total == rawBuffer.size) {
                        val nextSize = (rawBuffer.size * 2).coerceAtMost(maxBytes)
                        check(nextSize > total) { "Raw screencap exceeded maximum frame size" }
                        rawBuffer = rawBuffer.copyOf(nextSize)
                    }
                    val toRead = (rawBuffer.size - total).coerceAtMost(65536)
                    val read = input.read(rawBuffer, total, toRead)
                    if (read <= 0) break
                    total += read
                    check(total <= maxBytes) { "Raw screencap exceeded maximum frame size" }
                }
                val finished = process.waitFor(5, TimeUnit.SECONDS)
                errThread.join(500)
                if (!finished) {
                    process.destroyForcibly()
                    error("Raw screencap timed out")
                }
                val exit = process.exitValue()
                val errText = err.toString(Charsets.UTF_8.name()).trim()
                if (exit != 0) {
                    if (errText.contains("secure", ignoreCase = true)) {
                        throw SecureSurfaceException("FLAG_SECURE blocked raw screencap: $errText")
                    }
                    error("Raw screencap exited with code $exit${if (errText.isNotEmpty()) ": $errText" else ""}")
                }
                if (total == 0) {
                    throw SecureSurfaceException("Raw screencap returned empty output (possibly FLAG_SECURE)")
                }
                val parsed = CapturePixels.parseRawScreencap(rawBuffer, total, takeSpare())
                return GrabbedFrame(parsed.width, parsed.height, parsed.bgr)
            } finally {
                runCatching { process.destroy() }
            }
        }

        override fun release() {
            rawBuffer = ByteArray(0)
        }
    }
}
