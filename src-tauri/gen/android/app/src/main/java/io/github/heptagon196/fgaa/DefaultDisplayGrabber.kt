package io.github.heptagon196.fgaa

import android.content.Context
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.graphics.Rect
import android.hardware.HardwareBuffer
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.view.Surface
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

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

/** Pure driver contract so Tier 1 -> 2 -> 3 fallback and cleanup are unit-testable on the JVM. */
internal interface DefaultDisplayTierDriver {
    val tier: LocalShizukuCaptureTier
    val isEventDriven: Boolean
    fun start(width: Int, height: Int, densityDpi: Int, rotation: Int)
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
    private var currentWidth: Int = 0
    private var currentHeight: Int = 0
    private var currentDensityDpi: Int = 0
    private var currentRotation: Int = 0

    fun start(preferredTier: Int, width: Int, height: Int, densityDpi: Int, rotation: Int): TierActivationResult {
        require(VirtualFrame.validDimensions(width, height)) { "Invalid display dimensions: ${width}x${height}" }
        release()
        preferredTierCode = preferredTier
        currentWidth = width
        currentHeight = height
        currentDensityDpi = densityDpi
        currentRotation = rotation
        return activateCandidates(
            candidates = resolveCandidates(preferredTier),
            width = width,
            height = height,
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
        } catch (failure: Throwable) {
            consecutiveFailures++
            if (preferredTierCode == 0 && consecutiveFailures >= MAX_CONSECUTIVE_FAILURES_BEFORE_FALLBACK) {
                val lowerCandidates = drivers.filter { it.tier.code > current.tier.code }
                if (lowerCandidates.isNotEmpty()) {
                    releaseCurrentDriver()
                    val activated = activateCandidates(
                        candidates = lowerCandidates,
                        width = expectedWidth,
                        height = expectedHeight,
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
        width: Int,
        height: Int,
        densityDpi: Int,
        rotation: Int,
    ): TierActivationResult {
        val failures = mutableListOf<String>()
        for (driver in candidates) {
            try {
                driver.start(width, height, densityDpi, rotation)
                val firstFrame = driver.captureFrame(width, height)
                validateFrame(firstFrame, width, height)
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
 * - Tier 1: Mirror default display onto ImageReader (DisplayManager/DisplayManagerGlobal on API 34+,
 *           SurfaceControl.createDisplay on API 26-33).
 * - Tier 2: System single-frame ScreenCapture.captureDisplay (API 34+) / SurfaceControl.captureDisplay/screenshot.
 * - Tier 3: Raw `/system/bin/screencap` (without `-p`, parsed via CapturePixels.parseRawScreencap).
 */
internal class DefaultDisplayGrabber(
    private val context: Context,
    private val workerHandler: Handler,
    private val onPushFrame: (GrabbedFrame) -> Unit,
) {
    private val orchestrator = LocalCaptureTierOrchestrator(
        listOf(
            MirrorSurfaceDriver(context, workerHandler, onPushFrame),
            SystemScreenCaptureDriver(),
            ScreencapRawDriver(),
        ),
    )

    val activeTier: LocalShizukuCaptureTier get() = orchestrator.activeTier
    val isEventDriven: Boolean get() = orchestrator.activeDriver?.isEventDriven == true

    fun start(preferredTier: Int, width: Int, height: Int, densityDpi: Int, rotation: Int): TierActivationResult =
        orchestrator.start(preferredTier, width, height, densityDpi, rotation)

    fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame =
        orchestrator.captureNextFrame(expectedWidth, expectedHeight)

    fun release() = orchestrator.release()

    /**
     * Tier 1: Mirror default display (displayId = 0) into an ImageReader surface.
     * Event-driven low-latency capture; cleans up all temporary handles on failure.
     */
    private class MirrorSurfaceDriver(
        private val context: Context,
        private val workerHandler: Handler,
        private val onPushFrame: (GrabbedFrame) -> Unit,
    ) : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.MIRROR_SURFACE
        override val isEventDriven: Boolean = true

        private val frameLock = Any()
        @Volatile private var reader: ImageReader? = null
        private var virtualDisplay: VirtualDisplay? = null
        private var surfaceControlToken: IBinder? = null
        @Volatile private var latestFrame: GrabbedFrame? = null
        private var firstFrameLatch: CountDownLatch? = null
        private var expectedW = 0
        private var expectedH = 0

        @android.annotation.SuppressLint("WrongConstant", "BlockedPrivateApi")
        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
            release()
            expectedW = width
            expectedH = height
            val latch = CountDownLatch(1)
            firstFrameLatch = latch
            val images = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
            reader = images
            images.setOnImageAvailableListener({ source ->
                val grabbed = synchronized(frameLock) {
                    if (reader !== source) return@synchronized null
                    try {
                        source.acquireLatestImage()?.use { image ->
                            val plane = image.planes[0]
                            val bgr = CapturePixels.bgr(
                                plane.buffer,
                                image.width,
                                image.height,
                                plane.rowStride,
                                plane.pixelStride,
                            )
                            GrabbedFrame(image.width, image.height, bgr).also {
                                if (reader === source) {
                                    latestFrame = it
                                    latch.countDown()
                                }
                            }
                        }
                    } catch (error: Exception) {
                        if (reader === source) {
                            android.util.Log.w("FGAA", "Tier 1 mirror image acquisition failed", error)
                        }
                        null
                    }
                }
                if (grabbed != null) {
                    onPushFrame(grabbed)
                }
            }, workerHandler)

            try {
                if (Build.VERSION.SDK_INT >= 34) {
                    try {
                        startDisplayManagerMirror(width, height, densityDpi, images.surface)
                    } catch (dmError: Throwable) {
                        android.util.Log.w("FGAA", "API 34+ DisplayManager mirror failed, trying SurfaceControl", dmError)
                        startSurfaceControlMirror(width, height, images.surface)
                    }
                } else {
                    try {
                        startSurfaceControlMirror(width, height, images.surface)
                    } catch (scError: Throwable) {
                        android.util.Log.w("FGAA", "SurfaceControl mirror failed, trying DisplayManager auto-mirror", scError)
                        startDisplayManagerMirror(width, height, densityDpi, images.surface)
                    }
                }
            } catch (error: Throwable) {
                release()
                throw error
            }
        }

        @android.annotation.SuppressLint("WrongConstant")
        private fun startDisplayManagerMirror(width: Int, height: Int, densityDpi: Int, surface: Surface) {
            val shellContext = context.createPackageContext("com.android.shell", 0)
            val manager = DisplayManager::class.java.getDeclaredConstructor(Context::class.java).newInstance(shellContext)
            // DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR = 16
            val flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR
            val vd = manager.createVirtualDisplay(
                "FGAA local mirror",
                width,
                height,
                densityDpi.coerceIn(120, 640),
                surface,
                flags,
            ) ?: throw IllegalStateException("DisplayManager returned null mirror VirtualDisplay")
            virtualDisplay = vd
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun startSurfaceControlMirror(width: Int, height: Int, surface: Surface) {
            val scClass = Class.forName("android.view.SurfaceControl")
            val createDisplay = scClass.getMethod("createDisplay", String::class.java, Boolean::class.javaPrimitiveType)
            val displayToken = createDisplay.invoke(null, "FGAA local mirror", false) as? IBinder
                ?: throw IllegalStateException("SurfaceControl.createDisplay returned null token")
            surfaceControlToken = displayToken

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

            val bounds = Rect(0, 0, width, height)
            openTransaction.invoke(null)
            try {
                setDisplaySurface.invoke(null, displayToken, surface)
                setDisplayProjection.invoke(null, displayToken, 0, bounds, bounds)
                setDisplayLayerStack.invoke(null, displayToken, 0)
            } finally {
                closeTransaction.invoke(null)
            }
        }

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
            val existing = synchronized(frameLock) { latestFrame }
            if (existing != null) return existing
            val latch = firstFrameLatch
            if (latch != null) {
                latch.await(2500L, TimeUnit.MILLISECONDS)
            }
            return synchronized(frameLock) { latestFrame }
                ?: throw IllegalStateException("Timed out waiting for Tier 1 mirror first frame")
        }

        override fun release() {
            val oldReader: ImageReader?
            val oldVd: VirtualDisplay?
            val oldToken: IBinder?
            synchronized(frameLock) {
                oldReader = reader
                reader = null
                oldVd = virtualDisplay
                virtualDisplay = null
                oldToken = surfaceControlToken
                surfaceControlToken = null
                firstFrameLatch?.countDown()
                firstFrameLatch = null
                latestFrame = null
                runCatching { oldReader?.setOnImageAvailableListener(null, null) }
            }

            runCatching { oldVd?.surface = null }
            runCatching { oldVd?.release() }
            if (oldToken != null) {
                runCatching {
                    val scClass = Class.forName("android.view.SurfaceControl")
                    scClass.getMethod("destroyDisplay", IBinder::class.java).invoke(null, oldToken)
                }
            }
            synchronized(frameLock) {
                runCatching { oldReader?.close() }
            }
        }
    }

    /**
     * Tier 2: System single-frame capture via ScreenCapture.captureDisplay (API 34+) or
     * SurfaceControl.captureDisplay / screenshot (API 26-33).
     */
    private class SystemScreenCaptureDriver : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE
        override val isEventDriven: Boolean = false
        private var displayToken: IBinder? = null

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
        }

        @android.annotation.SuppressLint("BlockedPrivateApi")
        private fun resolveInternalDisplayToken(): IBinder {
            // Android 14+ DisplayControl.getPhysicalDisplayToken(physicalId)
            runCatching {
                val dc = Class.forName("com.android.server.display.DisplayControl")
                val ids = dc.getMethod("getPhysicalDisplayIds").invoke(null) as? LongArray
                if (ids != null && ids.isNotEmpty()) {
                    val token = dc.getMethod("getPhysicalDisplayToken", Long::class.javaPrimitiveType)
                        .invoke(null, ids[0]) as? IBinder
                    if (token != null) return token
                }
            }
            // Android 10-13 SurfaceControl.getInternalDisplayToken() or getPhysicalDisplayToken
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
            // Android 8-9 SurfaceControl.getBuiltInDisplay(0)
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
            // API 31-33: SurfaceControl.captureDisplay(DisplayCaptureArgs)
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

            // API 28-30: SurfaceControl.screenshot(Rect, int, int, int)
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
                val pixels = IntArray(w * h)
                software.getPixels(pixels, 0, w, 0, 0, w, h)
                val bgr = CapturePixels.bgrFromArgb(pixels, w, h)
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
    }

    /**
     * Tier 3: Raw `/system/bin/screencap` (without `-p`) to avoid PNG encoding overhead.
     */
    private class ScreencapRawDriver : DefaultDisplayTierDriver {
        override val tier: LocalShizukuCaptureTier = LocalShizukuCaptureTier.SCREENCAP_RAW
        override val isEventDriven: Boolean = false

        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) = Unit

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
            val process = ProcessBuilder("/system/bin/screencap")
                .redirectErrorStream(false)
                .start()
            try {
                val out = ByteArrayOutputStream(expectedWidth * expectedHeight * 4 + 32)
                val err = ByteArrayOutputStream()
                val errThread = Thread({
                    runCatching { process.errorStream.copyTo(err) }
                }, "FGAA screencap stderr").apply { start() }
                val buffer = ByteArray(65536)
                val maxBytes = 4_194_304L * 4L + 64L
                var total = 0L
                val input = process.inputStream
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    total += read
                    check(total <= maxBytes) { "Raw screencap exceeded maximum frame size" }
                    out.write(buffer, 0, read)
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
                val raw = out.toByteArray()
                if (raw.isEmpty()) {
                    throw SecureSurfaceException("Raw screencap returned empty output (possibly FLAG_SECURE)")
                }
                val parsed = CapturePixels.parseRawScreencap(raw)
                return GrabbedFrame(parsed.width, parsed.height, parsed.bgr)
            } finally {
                runCatching { process.destroy() }
            }
        }

        override fun release() = Unit
    }
}
