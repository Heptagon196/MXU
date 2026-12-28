package io.github.heptagon196.fgaa

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.display.VirtualDisplayConfig
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.*
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import app.tauri.plugin.JSObject
import io.github.fgaa.host.CapturedFrame
import io.github.fgaa.host.DirectMatFrame
import org.opencv.core.Mat
import java.util.concurrent.atomic.AtomicLong

/** One consent, one virtual display. No stored screenshots or reusable consent tokens. */
class LocalCaptureService : Service() {
    data class Frame(
        val width: Int,
        val height: Int,
        val bgr: ByteArray,
        val timestamp: Long,
        val wallTimestamp: Long = System.currentTimeMillis(),
        val orientation: Int = 0,
        val geometryEpoch: Long = 0L,
        val session: Int = -1,
        val displayWidth: Int = width,
        val displayHeight: Int = height,
        val sequence: Long = 0L,
    )

    private val handler = Handler(Looper.getMainLooper())
    private val frameLock = Any()
    private val conversionLock = Any()
    private val teardown = OrderedTeardownCoordinator()
    private val imageGate = LazyImageGate<Image>(teardown)
    private val geometryGuard = CaptureGeometryGuard()
    private val healthTracker = CaptureHealthTracker()
    private val bufferPool = FrameBufferPool(2)
    private var scratchMat: Mat? = null
    private var retainedImage: Image? = null
    private var retainedImageSession = -1
    private var retainedImageWidth = 0
    private var retainedImageHeight = 0

    private var captureThread: HandlerThread? = null
    private var projection: MediaProjection? = null
    @Volatile private var reader: ImageReader? = null
    private var display: VirtualDisplay? = null
    private var displayWidth = 0
    private var displayHeight = 0
    private var captureWidth = 0
    private var captureHeight = 0
    private var rotation = 0
    private var sessionRequestId = -1
    private var captureSession = -1
    private var activeEpoch = 0L
    private var frameSequence = 0L
    private var lastFrameMonoMs = 0L
    private var lastFrameWallMs = 0L
    private var sessionStartedAtMs = 0L
    private var lastNotificationText = ""
    private val battleReads = AtomicLong(0)
    private val battlePulls = AtomicLong(0)
    private val battleStaticHits = AtomicLong(0)
    @Volatile private var battleRequestsSession = -1
    @Volatile private var previewUntilMonoMs = 0L
    @Volatile private var appliedRefreshRateHz = 0f
    private val wakeLock by lazy { SessionWakeLock(this) }
    private val taskObserver = object : TaskSupervisorObserver {
        override fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {
            handler.post { updateForegroundNotification(snapshot) }
        }
    }

    private val callback = object : MediaProjection.Callback() {
        override fun onStop() {
            stopCapture(
                error = "Screen capture stopped by system",
                health = CaptureHealthState.PERMISSION_DISCONNECTED,
                recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
            )
        }
        override fun onCapturedContentResize(newWidth: Int, newHeight: Int) {
            resizeCapture(newWidth, newHeight, defaultDisplayRotation())
        }
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop-task") {
            // Notification stop-task routes directly through native supervisor + FGA bridge (zero WebView dependency).
            NativeTaskSupervisorRuntime.requestCancel("notification_stop_task")
            return START_NOT_STICKY
        }
        if (intent?.action == "stop") { stopCapture(null); return START_NOT_STICKY }
        if (projection != null) return START_NOT_STICKY
        sessionRequestId = intent?.getIntExtra("requestId", -1) ?: -1
        try {
            val manager = getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
                NotificationChannel("fgaa_capture", getString(R.string.capture_name), NotificationManager.IMPORTANCE_LOW))
            val initialText = NativeTaskSupervisorRuntime.supervisor.snapshot()
                .notificationSummary(getString(R.string.capture_description))
            lastNotificationText = initialText
            val notification = buildNotification(initialText)
            if (Build.VERSION.SDK_INT >= 29) startForeground(2401, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            else startForeground(2401, notification)
            @Suppress("DEPRECATION")
            val consent = intent?.getParcelableExtra<Intent>("consent") ?: error("Screen capture consent missing")
            check(requested && intent.getIntExtra("requestId", -1) == requestId) { "Screen capture request cancelled" }
            captureSession = NativeFrameBridge.begin(0)
            check(captureSession >= 0) { "Stop the current capture before starting another" }
            CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_ACCESSIBILITY, captureSession, 0)
            instance = this
            val metrics = metrics()
            displayWidth = metrics.widthPixels
            displayHeight = metrics.heightPixels
            val scaled = CaptureScaling.recognitionCaptureSize(displayWidth, displayHeight)
            captureWidth = scaled.width
            captureHeight = scaled.height
            rotation = defaultDisplayRotation()
            frameSequence = 0L
            sessionStartedAtMs = SystemClock.elapsedRealtime()
            val epoch = geometryGuard.startSession(
                ControllerSessionKey(captureSession, 0, displayWidth, displayHeight, rotation),
            )
            activeEpoch = epoch
            teardown.activate(epoch)
            healthTracker.activateSession(captureSession, epoch)
            projection = getSystemService(MediaProjectionManager::class.java).getMediaProjection(Activity.RESULT_OK, consent)
            projection!!.registerCallback(callback, handler)
            val worker = HandlerThread("FGAA capture").apply { start() }
            captureThread = worker
            val images = createReader(
                capWidth = captureWidth,
                capHeight = captureHeight,
                expectedRotation = rotation,
                expectedSession = captureSession,
                expectedEpoch = epoch,
            )
            reader = images
            val (createdDisplay, appliedHz) = createMirrorVirtualDisplay(
                mediaProjection = projection!!,
                width = captureWidth,
                height = captureHeight,
                densityDpi = metrics.densityDpi,
                surface = images.surface,
            )
            display = createdDisplay
            appliedRefreshRateHz = appliedHz
            wakeLock.acquire()
            NativeTaskSupervisorRuntime.supervisor.addPersistentObserver(taskObserver)
            requested = false
            lastError = null
            lastHealthState = CaptureHealthState.WAITING_FIRST_FRAME
            lastRecoveryAction = CaptureRecoveryAction.NONE
            RunControlsCoordinator.resetForegroundState()
            RunControlsCoordinator.updateLocalAccessibilityOverlayState(true)
            LocalInputService.instance?.syncForegroundFromInteractiveWindows(
                resetTracker = true,
                trigger = "capture_start",
            )
            FgaaLog.i("LocalCaptureService active display=${displayWidth}x${displayHeight} capture=${captureWidth}x${captureHeight} refreshRateHz=$appliedRefreshRateHz")
        } catch (error: Exception) {
            stopCapture(
                error = error.message ?: "Unable to start screen capture",
                health = CaptureHealthState.PERMISSION_DISCONNECTED,
                recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
            )
        }
        return START_NOT_STICKY
    }

    private fun createMirrorVirtualDisplay(
        mediaProjection: MediaProjection,
        width: Int,
        height: Int,
        densityDpi: Int,
        surface: Surface,
    ): Pair<VirtualDisplay, Float> {
        val flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR
        val targetHz = MirrorVirtualDisplayPolicy.targetRefreshRateHz(Build.VERSION.SDK_INT)
        if (Build.VERSION.SDK_INT >= 34 && targetHz > 0f) {
            val reflectiveMethod = runCatching {
                MediaProjection::class.java.getMethod(
                    "createVirtualDisplay",
                    VirtualDisplayConfig::class.java,
                    VirtualDisplay.Callback::class.java,
                    Handler::class.java,
                )
            }.getOrNull()
            if (reflectiveMethod != null) {
                val builder = VirtualDisplayConfig.Builder("FGAA capture", width, height, densityDpi)
                    .setFlags(flags)
                    .setSurface(surface)
                    .setRequestedRefreshRate(targetHz)
                runCatching {
                    VirtualDisplayConfig.Builder::class.java
                        .getMethod("setDisplayIdToMirror", Int::class.javaPrimitiveType)
                        .invoke(builder, Display.DEFAULT_DISPLAY)
                }
                runCatching {
                    VirtualDisplayConfig.Builder::class.java
                        .getMethod("setWindowManagerMirroringEnabled", Boolean::class.javaPrimitiveType)
                        .invoke(builder, true)
                }
                val config = builder.build()
                val created = runCatching {
                    reflectiveMethod.invoke(mediaProjection, config, null, handler) as? VirtualDisplay
                }.onFailure { error ->
                    val cause = (error as? java.lang.reflect.InvocationTargetException)?.targetException ?: error
                    android.util.Log.w(
                        "FGAA",
                        "MediaProjection.createVirtualDisplay(VirtualDisplayConfig) failed (${cause.javaClass.simpleName}: ${cause.message}); falling back to legacy overload",
                    )
                }.getOrNull()
                if (created != null) {
                    return created to targetHz
                }
            }
        }
        val legacy = mediaProjection.createVirtualDisplay(
            "FGAA capture",
            width,
            height,
            densityDpi,
            flags,
            surface,
            null,
            handler,
        )
        check(legacy != null) { "Unable to create capture display" }
        return legacy to 0f
    }

    // MediaProjection keeps the API 34+ 12 Hz mirror cap without idle `setSurface(null)` detach:
    // Android 14+ single-use MediaProjection tokens cannot recreate VirtualDisplay, and
    // `setSurface(null) -> setSurface(surface)` drops Display 0 mirroring on Android 16 (SDK 36).

    private fun buildNotification(contentText: String): Notification {
        val stop = PendingIntent.getService(this, 0, Intent(this, LocalCaptureService::class.java).setAction("stop"),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val stopTask = PendingIntent.getService(this, 1, Intent(this, LocalCaptureService::class.java).setAction("stop-task"),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, "fgaa_capture") else Notification.Builder(this)
        return builder.setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(getString(R.string.capture_name))
            .setContentText(contentText)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.task_stop), stopTask).build())
            .addAction(Notification.Action.Builder(null, getString(R.string.capture_stop), stop).build())
            .build()
    }

    private fun updateForegroundNotification(snapshot: SupervisedTaskSnapshot) {
        if (projection == null || instance !== this) return
        val nextText = snapshot.notificationSummary(getString(R.string.capture_description))
        if (nextText == lastNotificationText) return
        lastNotificationText = nextText
        runCatching {
            getSystemService(NotificationManager::class.java).notify(2401, buildNotification(nextText))
        }
    }

    @Suppress("DEPRECATION")
    private fun metrics() = DisplayMetrics().also {
        getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(it)
    }

    private fun defaultDisplayRotation(): Int =
        runCatching { getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: 0 }
            .getOrDefault(0)

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val newRotation = defaultDisplayRotation()
        // API 34+ reports the captured region via onCapturedContentResize, which can differ from
        // the full display, but 180-degree rotation / square folds keep width/height identical.
        if (Build.VERSION.SDK_INT < 34) {
            val size = metrics()
            resizeCapture(size.widthPixels, size.heightPixels, newRotation)
        } else if (newRotation != rotation && displayWidth > 0 && displayHeight > 0) {
            resizeCapture(displayWidth, displayHeight, newRotation)
        }
    }

    private fun ensureScratchMatLocked(): Mat? {
        if (!CapturePixels.isNativeOpenCvAvailable()) return null
        return scratchMat ?: runCatching { Mat() }.getOrNull()?.also { scratchMat = it }
    }

    private fun closeRetainedImageLocked() {
        runCatching { retainedImage?.close() }
        retainedImage = null
        retainedImageSession = -1
        retainedImageWidth = 0
        retainedImageHeight = 0
    }

    private fun releaseByteArrayPoolInternal() {
        synchronized(conversionLock) {
            bufferPool.clear()
            runCatching { scratchMat?.release() }
            scratchMat = null
        }
    }

    private fun swapRetainedImageLocked(image: Image, expectedSession: Int): Triple<Image, Int, Int> {
        val prev = retainedImage
        retainedImage = image
        retainedImageSession = expectedSession
        retainedImageWidth = image.width
        retainedImageHeight = image.height
        runCatching { prev?.close() }
        return Triple(image, retainedImageWidth, retainedImageHeight)
    }

    private fun convertRetainedImageToBgrLocked(image: Image, usePool: Boolean): Triple<Int, Int, ByteArray> {
        val plane = image.planes[0]
        val imageWidth = image.width
        val imageHeight = image.height
        val buf = plane.buffer.duplicate().apply { rewind() }
        val reusable = if (usePool) bufferPool.nextBufferExcluding(imageWidth * imageHeight * 3, frame?.bgr) else null
        val pixels = CapturePixels.bgrAppFast(
            buffer = buf,
            width = imageWidth,
            height = imageHeight,
            rowStride = plane.rowStride,
            pixelStride = plane.pixelStride,
            reusable = reusable,
            scratchMat = if (usePool) ensureScratchMatLocked() else null,
        )
        return Triple(imageWidth, imageHeight, pixels)
    }

    private fun commitConvertedFrame(
        source: ImageReader,
        expectedSession: Int,
        expectedEpoch: Long,
        expectedRotation: Int,
        imageWidth: Int,
        imageHeight: Int,
        pixels: ByteArray,
    ): Frame? = synchronized(frameLock) {
        if (!teardown.isFramePublishAllowed(expectedEpoch) ||
            reader !== source ||
            captureSession != expectedSession
        ) {
            return@synchronized null
        }
        if (imageWidth != captureWidth || imageHeight != captureHeight) {
            return@synchronized null
        }
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val seq = ++frameSequence
        val key = ControllerSessionKey(expectedSession, 0, displayWidth, displayHeight, expectedRotation)
        if (!geometryGuard.onFrameCaptured(key, expectedEpoch, seq, nowMono)) {
            return@synchronized null
        }
        // Pull-based App-side ImageReader: publish metadata-only to Rust so Rust holds 0 permanent
        // pixel bytes and lazily pulls guaranteed-fresh pixels via NativeFgaBridge.pullFramePixels.
        check(
            NativeFrameBridge.publishFrameSmart(
                session = expectedSession,
                captureWidth = imageWidth,
                captureHeight = imageHeight,
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                sequence = seq,
                bgr = pixels,
                preferLazyPull = true,
            ),
        ) {
            "Unable to publish native capture frame"
        }
        TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
        lastFrameMonoMs = nowMono
        lastFrameWallMs = nowWall
        val next = Frame(
            width = imageWidth,
            height = imageHeight,
            bgr = pixels,
            timestamp = nowMono,
            wallTimestamp = nowWall,
            orientation = expectedRotation,
            geometryEpoch = expectedEpoch,
            session = expectedSession,
            displayWidth = displayWidth,
            displayHeight = displayHeight,
            sequence = seq,
        )
        frame = next
        if (seq == 1L) {
            runCatching { source.setOnImageAvailableListener(null, null) }
        }
        notifyFrameWaitersLocked()
        next
    }

    private fun commitDirectMatMetadata(
        source: ImageReader,
        expectedSession: Int,
        expectedEpoch: Long,
        expectedRotation: Int,
        imageWidth: Int,
        imageHeight: Int,
    ): Boolean = synchronized(frameLock) {
        if (!teardown.isFramePublishAllowed(expectedEpoch) ||
            reader !== source ||
            captureSession != expectedSession ||
            imageWidth != captureWidth ||
            imageHeight != captureHeight
        ) {
            return@synchronized false
        }
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val seq = ++frameSequence
        val key = ControllerSessionKey(expectedSession, 0, displayWidth, displayHeight, expectedRotation)
        if (!geometryGuard.onFrameCaptured(key, expectedEpoch, seq, nowMono)) {
            return@synchronized false
        }
        check(
            NativeFrameBridge.publishMeta(
                session = expectedSession,
                captureWidth = imageWidth,
                captureHeight = imageHeight,
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                sequence = seq,
            ),
        ) {
            "Unable to publish native capture frame metadata"
        }
        TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
        lastFrameMonoMs = nowMono
        lastFrameWallMs = nowWall
        // Drop stale ByteArray snapshot while direct-Mat mode runs (retainedImage serves lazy BGR reads).
        frame = null
        if (seq == 1L) {
            runCatching { source.setOnImageAvailableListener(null, null) }
        }
        notifyFrameWaitersLocked()
        true
    }

    private fun createReader(
        capWidth: Int,
        capHeight: Int,
        expectedRotation: Int,
        expectedSession: Int,
        expectedEpoch: Long,
    ): ImageReader {
        // maxImages = 3: 1 retained latest Image for static gray->color & lazy BGR + 2 free slots for acquireLatestImage().
        val images = ImageReader.newInstance(capWidth, capHeight, PixelFormat.RGBA_8888, 3)
        // Only await the very first post-start/post-resize frame via listener; then unregister the
        // listener immediately so 30-60 FPS compositor frames incur zero wakeups or pixel conversions.
        images.setOnImageAvailableListener({ source ->
            try {
                if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return@setOnImageAvailableListener
                val converted = try {
                    synchronized(conversionLock) {
                        if (!teardown.isFramePublishAllowed(expectedEpoch) || reader !== source) return@synchronized null
                        val nextImg = source.acquireLatestImage() ?: return@synchronized null
                        val (retained, _, _) = swapRetainedImageLocked(nextImg, expectedSession)
                        convertRetainedImageToBgrLocked(retained, usePool = true)
                    }
                } finally {
                    teardown.exitImageAcquisition()
                } ?: return@setOnImageAvailableListener

                val published = commitConvertedFrame(
                    source = source,
                    expectedSession = expectedSession,
                    expectedEpoch = expectedEpoch,
                    expectedRotation = expectedRotation,
                    imageWidth = converted.first,
                    imageHeight = converted.second,
                    pixels = converted.third,
                )
                if (published != null) {
                    runCatching { source.setOnImageAvailableListener(null, null) }
                }
            } catch (error: Exception) {
                handler.post { if (reader === source) stopCapture(error.message ?: "Screen capture failed") }
            }
        }, Handler(checkNotNull(captureThread).looper))
        return images
    }

    /**
     * Zero-`ByteArray` direct-Mat on-demand acquisition for `LOCAL_ACCESSIBILITY` battles (Item 3).
     * Acquires latest compositor `Image` (or reuses `retainedImage` on static screens) and converts
     * directly into a fresh caller-owned `CV_8UC1` (`!color`) or `CV_8UC3` (`color`) OpenCV `Mat`.
     */
    internal fun acquireLatestMatOnDemand(expectedSession: Int, color: Boolean): DirectMatFrame? {
        if (!CapturePixels.isNativeOpenCvAvailable()) return null
        val (source, currentSession, expectedEpoch, expectedRotation, expectedW, expectedH) = synchronized(frameLock) {
            val activeReader = reader ?: error("Screen capture is stopped")
            MatAcquireSnapshot(activeReader, captureSession, activeEpoch, rotation, captureWidth, captureHeight)
        }
        check(currentSession == expectedSession) { "Battle capture session changed" }
        if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return null

        var freshImage = false
        var imgW = 0
        var imgH = 0
        var dstMat: Mat? = null
        try {
            val converted = synchronized(conversionLock) {
                if (!teardown.isFramePublishAllowed(expectedEpoch) || reader !== source) return@synchronized false
                val nextImg = source.acquireLatestImage()
                if (nextImg != null) {
                    if (nextImg.width != expectedW || nextImg.height != expectedH) {
                        runCatching { nextImg.close() }
                        return@synchronized false
                    }
                    swapRetainedImageLocked(nextImg, expectedSession)
                    freshImage = true
                }
                val img = retainedImage?.takeIf {
                    retainedImageSession == expectedSession &&
                        retainedImageWidth == expectedW &&
                        retainedImageHeight == expectedH
                } ?: return@synchronized false
                val plane = img.planes[0]
                imgW = img.width
                imgH = img.height
                val buf = plane.buffer.duplicate().apply { rewind() }
                val mat = try {
                    Mat()
                } catch (_: LinkageError) {
                    return@synchronized false
                }
                dstMat = mat
                val ok = CapturePixels.rgbaToMatAppFast(
                    buffer = buf,
                    width = imgW,
                    height = imgH,
                    rowStride = plane.rowStride,
                    pixelStride = plane.pixelStride,
                    color = color,
                    dstMat = mat,
                )
                if (!ok) {
                    runCatching { mat.release() }
                    dstMat = null
                    return@synchronized false
                }
                if (freshImage) {
                    CaptureBlackFrameMonitor.observeRgbaBuffer(
                        buffer = buf,
                        width = imgW,
                        height = imgH,
                        rowStride = plane.rowStride,
                        pixelStride = plane.pixelStride,
                    )
                    bufferPool.clear()
                    runCatching { scratchMat?.release() }
                    scratchMat = null
                }
                true
            }
            if (!converted || dstMat == null) return null
        } catch (error: Throwable) {
            runCatching { dstMat?.release() }
            throw error
        } finally {
            teardown.exitImageAcquisition()
        }

        val ownedMat = dstMat
        try {
            battleReads.incrementAndGet()
            if (freshImage) {
                val committed = commitDirectMatMetadata(
                    source = source,
                    expectedSession = expectedSession,
                    expectedEpoch = expectedEpoch,
                    expectedRotation = expectedRotation,
                    imageWidth = imgW,
                    imageHeight = imgH,
                )
                check(committed) { "Battle capture session changed" }
                battlePulls.incrementAndGet()
            } else {
                synchronized(frameLock) {
                    check(captureSession == expectedSession && reader === source && frameSequence > 0L) {
                        "Battle capture session changed"
                    }
                }
                battleStaticHits.incrementAndGet()
            }
            val expectedW = imgW
            val expectedH = imgH
            return DirectMatFrame(
                width = expectedW,
                height = expectedH,
                mat = ownedMat,
                isColor = color,
                materializeFrame = {
                    materializeBgrCopyInternal(expectedSession, expectedW, expectedH)?.let { bytes ->
                        CapturedFrame.fromBgr(expectedW, expectedH, bytes)
                    }
                },
            )
        } catch (error: Throwable) {
            runCatching { ownedMat.release() }
            throw error
        }
    }

    /** Non-blocking lazy BGR materialization from `retainedImage` or cached `frame` (returns `null` if closed/resized). */
    internal fun materializeBgrCopyInternal(
        expectedSession: Int,
        expectedWidth: Int,
        expectedHeight: Int,
    ): ByteArray? {
        val (source, currentSession, expectedEpoch) = synchronized(frameLock) {
            val activeReader = reader ?: return@synchronized null
            if (captureSession != expectedSession || captureWidth != expectedWidth || captureHeight != expectedHeight) {
                return@synchronized null
            }
            Triple(activeReader, captureSession, activeEpoch)
        } ?: return null
        if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return null
        return try {
            synchronized(conversionLock) {
                if (!teardown.isFramePublishAllowed(expectedEpoch) || reader !== source) return@synchronized null
                val nextImg = runCatching { source.acquireLatestImage() }.getOrNull()
                if (nextImg != null) {
                    swapRetainedImageLocked(nextImg, currentSession)
                }
                val img = retainedImage?.takeIf {
                    retainedImageSession == currentSession &&
                        retainedImageWidth == expectedWidth &&
                        retainedImageHeight == expectedHeight
                }
                if (img != null) {
                    runCatching { convertRetainedImageToBgrLocked(img, usePool = false).third }.getOrNull()
                } else {
                    frame?.takeIf {
                        it.session == currentSession && it.width == expectedWidth && it.height == expectedHeight
                    }?.bgr?.copyOf()
                }
            }
        } finally {
            teardown.exitImageAcquisition()
        }
    }

    /**
     * Lazy on-demand acquisition for direct battle fallback, live preview, and recording.
     * Enters [OrderedTeardownCoordinator.tryEnterImageAcquisition] BEFORE touching [ImageReader],
     * exits BEFORE taking [frameLock], and converts via OpenCV NEON only when a newer compositor
     * frame is actually present (or lazily from `retainedImage` if direct-Mat cleared `frame`).
     */
    internal fun acquireLatestOnDemand(fromBattle: Boolean = false): Frame {
        val (source, expectedSession, expectedEpoch, expectedRotation) = synchronized(frameLock) {
            val activeReader = reader ?: error("Screen capture is stopped")
            Quad(activeReader, captureSession, activeEpoch, rotation)
        }
        if (fromBattle) {
            battleReads.incrementAndGet()
        }
        var fresh = false
        val converted = if (teardown.tryEnterImageAcquisition(expectedEpoch)) {
            try {
                synchronized(conversionLock) {
                    if (!teardown.isFramePublishAllowed(expectedEpoch) || reader !== source) {
                        null
                    } else {
                        val nextImg = source.acquireLatestImage()
                        if (nextImg != null) {
                            fresh = true
                            val (retained, _, _) = swapRetainedImageLocked(nextImg, expectedSession)
                            convertRetainedImageToBgrLocked(retained, usePool = true)
                        } else if (frame?.session != expectedSession && retainedImage != null && retainedImageSession == expectedSession) {
                            convertRetainedImageToBgrLocked(retainedImage!!, usePool = true)
                        } else {
                            null
                        }
                    }
                }
            } finally {
                teardown.exitImageAcquisition()
            }
        } else {
            null
        }
        if (converted != null) {
            if (fresh) {
                val published = commitConvertedFrame(
                    source = source,
                    expectedSession = expectedSession,
                    expectedEpoch = expectedEpoch,
                    expectedRotation = expectedRotation,
                    imageWidth = converted.first,
                    imageHeight = converted.second,
                    pixels = converted.third,
                )
                if (published != null) {
                    if (fromBattle) {
                        battlePulls.incrementAndGet()
                    }
                    return published
                }
            } else {
                val materialized = synchronized(frameLock) {
                    if (captureSession == expectedSession && reader === source && frameSequence > 0L) {
                        Frame(
                            width = converted.first,
                            height = converted.second,
                            bgr = converted.third,
                            timestamp = lastFrameMonoMs.takeIf { it > 0L } ?: SystemClock.elapsedRealtime(),
                            wallTimestamp = lastFrameWallMs.takeIf { it > 0L } ?: System.currentTimeMillis(),
                            orientation = expectedRotation,
                            geometryEpoch = expectedEpoch,
                            session = expectedSession,
                            displayWidth = displayWidth,
                            displayHeight = displayHeight,
                            sequence = frameSequence,
                        ).also { frame = it }
                    } else {
                        null
                    }
                }
                if (materialized != null) {
                    if (fromBattle) {
                        battleStaticHits.incrementAndGet()
                    }
                    return materialized
                }
            }
        }
        val existing = synchronized(frameLock) {
            frame?.takeIf { it.session == expectedSession }
        } ?: error("No screen capture frame available")
        if (fromBattle) {
            battleStaticHits.incrementAndGet()
        }
        return existing
    }

    private data class Quad(
        val reader: ImageReader,
        val session: Int,
        val epoch: Long,
        val rotation: Int,
    )

    private data class MatAcquireSnapshot(
        val reader: ImageReader,
        val session: Int,
        val epoch: Long,
        val rotation: Int,
        val captureWidth: Int,
        val captureHeight: Int,
    )

    private fun resizeCapture(newDisplayWidth: Int, newDisplayHeight: Int, newRotation: Int) {
        val currentDisplay = display ?: return
        if (newDisplayWidth == displayWidth && newDisplayHeight == displayHeight && newRotation == rotation) return
        try {
            require(
                newDisplayWidth in 1..4096 &&
                    newDisplayHeight in 1..4096 &&
                    newDisplayWidth.toLong() * newDisplayHeight <= 4_194_304,
            ) { "Unsupported capture dimensions" }
            val nextScaled = CaptureScaling.recognitionCaptureSize(newDisplayWidth, newDisplayHeight)
            // A running action was planned against the old geometry. Preserve
            // capture consent, cancel active touches & discard pending gestures immediately,
            // and rotate the native session so no stale frame or buffered tap can execute.
            NativeFgaBridge.stopActiveTask()
            LocalInputService.instance?.cancelAndDiscardPending("Display geometry changed; touch sequence cancelled")

            val oldReader = reader
            teardown.stopOrdered(
                onDisableInputAndFrames = {
                    synchronized(frameLock) {
                        frame = null
                        if (captureSession >= 0) {
                            CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_ACCESSIBILITY, captureSession, 0)
                            NativeFrameBridge.clear(captureSession)
                            captureSession = -1
                        }
                        reader = null
                    }
                },
                onDetachListeners = {
                    oldReader?.setOnImageAvailableListener(null, null)
                    imageGate.closeRetained()
                    synchronized(conversionLock) {
                        closeRetainedImageLocked()
                    }
                },
                onCloseReaderAndDisplay = {
                    currentDisplay.surface = null
                    oldReader?.close()
                },
            )
            synchronized(frameLock) {
                val nextSession = NativeFrameBridge.begin(0)
                check(nextSession >= 0) { "Unable to allocate capture session after resize" }
                CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_ACCESSIBILITY, nextSession, 0)
                captureSession = nextSession
                val newKey = ControllerSessionKey(nextSession, 0, newDisplayWidth, newDisplayHeight, newRotation)
                val directive = geometryGuard.onGeometryChanged(newKey)
                val nextEpoch = directive.geometryEpoch
                activeEpoch = nextEpoch
                frameSequence = 0L
                sessionStartedAtMs = SystemClock.elapsedRealtime()
                teardown.activate(nextEpoch)
                healthTracker.activateSession(nextSession, nextEpoch)
                val replacement = createReader(
                    capWidth = nextScaled.width,
                    capHeight = nextScaled.height,
                    expectedRotation = newRotation,
                    expectedSession = nextSession,
                    expectedEpoch = nextEpoch,
                )
                try {
                    currentDisplay.resize(nextScaled.width, nextScaled.height, metrics().densityDpi)
                    displayWidth = newDisplayWidth
                    displayHeight = newDisplayHeight
                    captureWidth = nextScaled.width
                    captureHeight = nextScaled.height
                    rotation = newRotation
                    reader = replacement
                    currentDisplay.surface = replacement.surface
                } catch (error: Exception) {
                    replacement.setOnImageAvailableListener(null, null)
                    replacement.close()
                    throw error
                }
            }
            RunControlsCoordinator.refresh()
        } catch (error: Exception) {
            stopCapture(error.message ?: "Unable to resize screen capture")
        }
    }

    private fun release() {
        appliedRefreshRateHz = 0f
        foldBattleCountersIfActive()
        NativeTaskSupervisorRuntime.supervisor.removePersistentObserver(taskObserver)
        lastNotificationText = ""
        val ownedCapture = instance === this
        val oldProjection = projection
        val oldDisplay = display
        val oldReader = reader
        val oldThread = captureThread

        teardown.stopOrdered(
            onDisableInputAndFrames = {
                projection = null
                display = null
                captureThread = null
                synchronized(frameLock) {
                    reader = null
                    if (captureSession >= 0) {
                        CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_ACCESSIBILITY, captureSession, 0)
                        NativeFrameBridge.clear(captureSession)
                        captureSession = -1
                    }
                    geometryGuard.stop()
                    if (instance === this) frame = null
                    notifyFrameWaitersLocked()
                }
                if (ownedCapture) {
                    LocalInputService.instance?.cancelAndDiscardPending("Screen capture stopped; touch sequence cancelled")
                }
            },
            onDetachListeners = {
                oldProjection?.unregisterCallback(callback)
                oldReader?.setOnImageAvailableListener(null, null)
                imageGate.closeRetained()
                synchronized(conversionLock) {
                    closeRetainedImageLocked()
                }
            },
            onCloseReaderAndDisplay = {
                // Detach surface & release VirtualDisplay BEFORE closing ImageReader to avoid
                // abandoned BufferQueue producer errors, and ensure WakeLock always releases.
                runCatching { oldDisplay?.surface = null }
                runCatching { oldDisplay?.release() }
                runCatching { oldReader?.close() }
                runCatching { oldThread?.quitSafely() }
                runCatching { oldProjection?.stop() }
                synchronized(conversionLock) {
                    runCatching { scratchMat?.release() }
                    scratchMat = null
                    bufferPool.clear()
                }
                wakeLock.release()
                displayWidth = 0
                displayHeight = 0
                captureWidth = 0
                captureHeight = 0
                rotation = 0
                activeEpoch = 0L
                frameSequence = 0L
                lastFrameMonoMs = 0L
                lastFrameWallMs = 0L
            },
        )
        if (instance === this) instance = null
        if (sessionRequestId == requestId) requested = false
        if (ownedCapture || instance == null) {
            RunControlsCoordinator.updateLocalAccessibilityOverlayState(false)
        }
    }

    fun stopCapture(
        error: String?,
        health: CaptureHealthState = if (error.isNullOrEmpty()) CaptureHealthState.DISCONNECTED else CaptureHealthState.STALE_NO_FRAMES,
        recovery: CaptureRecoveryAction = if (error.isNullOrEmpty()) CaptureRecoveryAction.NONE else CaptureRecoveryAction.REBUILD_CAPTURE,
    ) {
        if (sessionRequestId == requestId || instance === this) {
            lastError = error
            lastHealthState = health
            lastRecoveryAction = recovery
        }
        if (!error.isNullOrEmpty()) {
            FgaaLog.w("LocalCaptureService stopped with error: $error")
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = error,
                recoveryNote = "Local screen capture interrupted: $error",
            )
        } else {
            BackgroundPiRecoveryManager.cancelActiveRecovery("local_capture_disconnected")
        }
        release()
        CaptureBlackFrameMonitor.reset()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (projection != null) {
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = "Local capture service destroyed by system",
                recoveryNote = "Local screen capture service terminated unexpectedly",
            )
        }
        release()
        super.onDestroy()
    }

    internal fun validateInputInternal(
        expectedSession: Int,
        displayId: Int,
        expectedWidth: Int,
        expectedHeight: Int,
        observedRotation: Int,
    ): GeometryValidation = synchronized(frameLock) {
        geometryGuard.validateInput(
            captureSession = expectedSession,
            displayId = displayId,
            width = expectedWidth,
            height = expectedHeight,
            orientation = observedRotation,
        )
    }

    @Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")
    private fun notifyFrameWaitersLocked() {
        (frameLock as java.lang.Object).notifyAll()
    }

    @Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")
    private fun waitForFrameLocked(timeoutMs: Long) {
        (frameLock as java.lang.Object).wait(timeoutMs)
    }

    internal fun awaitSettledFrameInternal(
        expectedWidth: Int,
        expectedHeight: Int,
        timeoutMs: Long,
    ): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) return false
        val deadline = SystemClock.elapsedRealtime() + timeoutMs.coerceAtLeast(0L)
        synchronized(frameLock) {
            while (instance === this && projection != null) {
                val current = frame
                if (current != null &&
                    !geometryGuard.awaitingFreshFrame &&
                    current.session == captureSession &&
                    (expectedWidth <= 0 || current.displayWidth == expectedWidth) &&
                    (expectedHeight <= 0 || current.displayHeight == expectedHeight)
                ) {
                    return true
                }
                val remaining = deadline - SystemClock.elapsedRealtime()
                if (remaining <= 0L) return false
                runCatching { waitForFrameLocked(remaining) }
            }
            return false
        }
    }

    internal fun currentHealthReport(): CaptureHealthReport = synchronized(frameLock) {
        val current = frame
        val lastAtMono = current?.timestamp ?: lastFrameMonoMs
        val lastAtWall = current?.wallTimestamp ?: lastFrameWallMs
        healthTracker.evaluate(
            nowMs = SystemClock.elapsedRealtime(),
            input = CaptureHealthInput(
                sessionGeneration = geometryGuard.geometryEpoch,
                permissionAlive = projection != null,
                serviceAlive = display != null,
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame || (current == null && frameSequence <= 0L),
                sessionStartedAtMs = sessionStartedAtMs,
                lastFrameSequence = frameSequence,
                lastFrameAtMs = lastAtMono,
                lastFrameWallMs = lastAtWall,
                liveProbeHealthy = display != null && reader != null,
                permissionError = lastError ?: "",
            ),
        )
    }

    private fun foldBattleCountersIfActive(): CaptureCounterSnapshot? {
        if (battleRequestsSession < 0) return null
        battleRequestsSession = -1
        val reads = battleReads.getAndSet(0L)
        val pulls = battlePulls.getAndSet(0L)
        val staticHits = battleStaticHits.getAndSet(0L)
        cumulativeReads.addAndGet(reads)
        cumulativePulls.addAndGet(pulls)
        cumulativeStaticHits.addAndGet(staticHits)
        return CaptureCounterSnapshot(
            batchReads = reads,
            batchPulls = pulls,
            batchStaticHits = staticHits,
            batchStatusOnly = 0L,
        )
    }

    companion object {
        @Volatile var instance: LocalCaptureService? = null; private set
        @Volatile var requested = false; private set
        @Volatile var requestId = 0; private set
        @Volatile private var frame: Frame? = null
        @Volatile private var lastError: String? = null
        @Volatile private var lastHealthState: CaptureHealthState = CaptureHealthState.DISCONNECTED
        @Volatile private var lastRecoveryAction: CaptureRecoveryAction = CaptureRecoveryAction.NONE
        private val cumulativeReads = AtomicLong(0L)
        private val cumulativePulls = AtomicLong(0L)
        private val cumulativeStaticHits = AtomicLong(0L)
        private val cumulativeStatusOnly = AtomicLong(0L)

        fun begin(): Boolean {
            if (requested || instance != null) return false
            requestId++
            requested = true
            lastError = null
            lastHealthState = CaptureHealthState.WAITING_FIRST_FRAME
            lastRecoveryAction = CaptureRecoveryAction.NONE
            frame = null
            return true
        }

        fun fail(error: String, token: Int = requestId) {
            if (token == requestId) {
                requested = false
                lastError = error
                lastHealthState = CaptureHealthState.PERMISSION_DISCONNECTED
                lastRecoveryAction = CaptureRecoveryAction.REGRANT_PERMISSION
                frame = null
            }
        }

        fun cancel() {
            requestId++
            requested = false
            instance?.stopCapture(null)
            RunControlsCoordinator.updateLocalAccessibilityOverlayState(false)
        }

        fun bumpPreviewWindow(durationMs: Long) {
            val active = instance ?: return
            if (durationMs > 0L) {
                val clamped = durationMs.coerceIn(1_000L, 15_000L)
                active.previewUntilMonoMs = SystemClock.elapsedRealtime() + clamped
            } else {
                active.previewUntilMonoMs = 0L
            }
            BattleMemoryLifecycleRuntime.onGuardStateChanged()
        }

        fun isPreviewActive(): Boolean {
            val active = instance ?: return false
            return SystemClock.elapsedRealtime() < active.previewUntilMonoMs
        }

        internal fun beginBattleRequests(session: Int) {
            val active = instance ?: return
            check(active.captureSession == session) { "Local capture session changed" }
            active.foldBattleCountersIfActive()
            active.battleReads.set(0L)
            active.battlePulls.set(0L)
            active.battleStaticHits.set(0L)
            active.battleRequestsSession = session
            active.releaseByteArrayPoolInternal()
        }

        internal fun endBattleRequests() {
            val active = instance ?: return
            val folded = active.foldBattleCountersIfActive()
            if (folded == null) return
            FgaaLog.i(
                "LocalCapture battle capture reads=${folded.batchReads} pulls=${folded.batchPulls} static=${folded.batchStaticHits}",
            )
        }

        internal fun captureCountersSnapshot(): CaptureCounterSnapshot {
            val active = instance
            val inFlight = if (active != null && active.battleRequestsSession >= 0) {
                CaptureCounterSnapshot(
                    batchReads = active.battleReads.get(),
                    batchPulls = active.battlePulls.get(),
                    batchStaticHits = active.battleStaticHits.get(),
                    batchStatusOnly = 0L,
                )
            } else {
                CaptureCounterSnapshot()
            }
            return CaptureCounterSnapshot(
                batchReads = cumulativeReads.get(),
                batchPulls = cumulativePulls.get(),
                batchStaticHits = cumulativeStaticHits.get(),
                batchStatusOnly = cumulativeStatusOnly.get(),
            ) + inFlight
        }

        internal fun acquireFreshFrameMetadata(): FreshFrameMetadata {
            val active = instance ?: return FreshFrameMetadata(ok = false, error = "no_active_capture")
            val prevSeq = frame?.sequence ?: 0L
            val fresh = runCatching { active.acquireLatestOnDemand(fromBattle = false) }.getOrElse { error ->
                return FreshFrameMetadata(
                    ok = false,
                    error = error.message?.takeIf { it.isNotBlank() } ?: "no_frame_available",
                )
            }
            val nowMono = SystemClock.elapsedRealtime()
            val ageMs = if (fresh.timestamp > 0L) (nowMono - fresh.timestamp).coerceAtLeast(0L) else 0L
            return FreshFrameMetadata(
                ok = true,
                frameSequence = fresh.sequence,
                capturedAtMs = fresh.wallTimestamp,
                ageMs = ageMs,
                displayId = 0,
                captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY,
                changed = fresh.sequence != prevSeq,
            )
        }

        internal fun battleMat(expectedSession: Int, color: Boolean): DirectMatFrame? {
            val active = instance ?: error("No screen capture frame available")
            return active.acquireLatestMatOnDemand(expectedSession = expectedSession, color = color)
        }

        internal fun battleFrame(expectedSession: Int): Frame {
            val active = instance ?: error("No screen capture frame available")
            val result = active.acquireLatestOnDemand(fromBattle = true)
            check(result.session == expectedSession) { "Battle capture session changed" }
            return result
        }

        fun latestFrame(): Frame {
            val active = instance
            if (active != null) {
                return active.acquireLatestOnDemand(fromBattle = false)
            }
            return frame ?: error("No screen capture frame available")
        }

        internal fun pullPixelsForBridge(
            expectedSession: Int,
            expectedCaptureWidth: Int,
            expectedCaptureHeight: Int,
        ): ByteArray? {
            val active = instance ?: return null
            return active.materializeBgrCopyInternal(
                expectedSession = expectedSession,
                expectedWidth = expectedCaptureWidth,
                expectedHeight = expectedCaptureHeight,
            ) ?: runCatching { active.acquireLatestOnDemand(fromBattle = false) }.getOrNull()
                ?.takeIf {
                    it.session == expectedSession &&
                        it.width == expectedCaptureWidth &&
                        it.height == expectedCaptureHeight
                }?.bgr?.copyOf()
        }

        /**
         * Off-main-thread bounded wait for the first post-resize frame after display rotation so
         * transparent native controller rebinding does not race with [ImageReader] rebuilds.
         */
        fun awaitSettledFrame(
            expectedWidth: Int = 0,
            expectedHeight: Int = 0,
            timeoutMs: Long = 500L,
        ): Boolean = instance?.awaitSettledFrameInternal(expectedWidth, expectedHeight, timeoutMs) ?: false

        fun validateInput(
            captureSession: Int,
            displayId: Int,
            width: Int,
            height: Int,
            orientation: Int,
        ): GeometryValidation {
            val active = instance ?: return GeometryValidation.Rejected("Screen capture is stopped")
            return active.validateInputInternal(captureSession, displayId, width, height, orientation)
        }

        fun status(): JSObject {
            val active = instance
            val current = frame
            val report = active?.currentHealthReport()
            val lastMono = current?.timestamp ?: active?.lastFrameMonoMs ?: 0L
            val lastWall = current?.wallTimestamp ?: active?.lastFrameWallMs ?: 0L
            val frameAge = report?.frameAgeMs ?: (if (lastMono > 0L) SystemClock.elapsedRealtime() - lastMono else -1L)
            val awaiting = active?.let {
                it.geometryGuard.awaitingFreshFrame || (current == null && it.frameSequence <= 0L)
            } ?: true
            return JSObject()
                .put("active", active != null)
                .put("requesting", requested)
                .put("session", active?.captureSession ?: -1)
                .put("width", current?.displayWidth ?: active?.displayWidth ?: 0)
                .put("height", current?.displayHeight ?: active?.displayHeight ?: 0)
                .put("displayWidth", current?.displayWidth ?: active?.displayWidth ?: 0)
                .put("displayHeight", current?.displayHeight ?: active?.displayHeight ?: 0)
                .put("captureWidth", current?.width ?: active?.captureWidth ?: 0)
                .put("captureHeight", current?.height ?: active?.captureHeight ?: 0)
                .put("orientation", active?.rotation ?: 0)
                .put("geometryEpoch", active?.geometryGuard?.geometryEpoch ?: 0L)
                .put("awaitingFreshFrame", awaiting)
                .put("lastFrameAtMs", lastMono)
                .put("lastFrameWallMs", lastWall)
                .put("frameAgeMs", frameAge)
                .put("healthState", (report?.state ?: lastHealthState).name)
                .put("recoveryAction", (report?.recoveryAction ?: lastRecoveryAction).name)
                .put("wakeLockHeld", active?.wakeLock?.isHeld ?: false)
                .put("mirrorSurfaceDetached", false)
                .put("mirrorRefreshRateHz", (active?.appliedRefreshRateHz ?: 0f).toDouble())
                .put("error", lastError ?: "")
        }
    }
}
