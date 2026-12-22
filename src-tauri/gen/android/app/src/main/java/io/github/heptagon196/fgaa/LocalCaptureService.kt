package io.github.heptagon196.fgaa

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.*
import android.util.DisplayMetrics
import android.view.Display
import app.tauri.plugin.JSObject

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
    )

    private val handler = Handler(Looper.getMainLooper())
    private val frameLock = Any()
    private val teardown = OrderedTeardownCoordinator()
    private val geometryGuard = CaptureGeometryGuard()
    private val healthTracker = CaptureHealthTracker()

    private var captureThread: HandlerThread? = null
    private var projection: MediaProjection? = null
    @Volatile private var reader: ImageReader? = null
    private var display: VirtualDisplay? = null
    private var width = 0
    private var height = 0
    private var rotation = 0
    private var sessionRequestId = -1
    private var captureSession = -1
    private var frameSequence = 0L
    private var sessionStartedAtMs = 0L
    private var lastNotificationText = ""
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
            width = metrics.widthPixels
            height = metrics.heightPixels
            rotation = defaultDisplayRotation()
            frameSequence = 0L
            sessionStartedAtMs = SystemClock.elapsedRealtime()
            val epoch = geometryGuard.startSession(ControllerSessionKey(captureSession, 0, width, height, rotation))
            teardown.activate(epoch)
            healthTracker.activateSession(captureSession, epoch)
            projection = getSystemService(MediaProjectionManager::class.java).getMediaProjection(Activity.RESULT_OK, consent)
            projection!!.registerCallback(callback, handler)
            val worker = HandlerThread("FGAA capture").apply { start() }
            captureThread = worker
            val images = createReader(width, height, rotation, captureSession, epoch)
            reader = images
            display = projection!!.createVirtualDisplay("FGAA capture", width, height, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, images.surface, null, handler)
            check(display != null) { "Unable to create capture display" }
            wakeLock.acquire()
            NativeTaskSupervisorRuntime.supervisor.addPersistentObserver(taskObserver)
            requested = false
            lastError = null
            lastHealthState = CaptureHealthState.WAITING_FIRST_FRAME
            lastRecoveryAction = CaptureRecoveryAction.NONE
            RunControlsCoordinator.resetForegroundState()
            RunControlsCoordinator.updateLocalAccessibilityOverlayState(true)
        } catch (error: Exception) {
            stopCapture(
                error = error.message ?: "Unable to start screen capture",
                health = CaptureHealthState.PERMISSION_DISCONNECTED,
                recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
            )
        }
        return START_NOT_STICKY
    }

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
        } else if (newRotation != rotation && width > 0 && height > 0) {
            resizeCapture(width, height, newRotation)
        }
    }

    private fun createReader(
        newWidth: Int,
        newHeight: Int,
        expectedRotation: Int,
        expectedSession: Int,
        expectedEpoch: Long,
    ): ImageReader {
        val images = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 2)
        images.setOnImageAvailableListener({ source ->
            // Release in-flight image permit BEFORE acquiring frameLock so teardown never deadlocks.
            if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return@setOnImageAvailableListener
            var bgr: ByteArray? = null
            var imageWidth = 0
            var imageHeight = 0
            try {
                if (reader === source) {
                    source.acquireLatestImage()?.use { image ->
                        val plane = image.planes[0]
                        imageWidth = image.width
                        imageHeight = image.height
                        bgr = CapturePixels.bgr(plane.buffer, imageWidth, imageHeight, plane.rowStride, plane.pixelStride)
                    }
                }
            } catch (error: Exception) {
                handler.post { if (reader === source) stopCapture(error.message ?: "Screen capture failed") }
            } finally {
                teardown.exitImageAcquisition()
            }

            val pixels = bgr ?: return@setOnImageAvailableListener
            try {
                synchronized(frameLock) {
                    if (!teardown.isFramePublishAllowed(expectedEpoch) ||
                        reader !== source ||
                        captureSession != expectedSession
                    ) {
                        return@synchronized
                    }
                    if (imageWidth != width || imageHeight != height) {
                        return@synchronized
                    }
                    val nowMono = SystemClock.elapsedRealtime()
                    val nowWall = System.currentTimeMillis()
                    val seq = ++frameSequence
                    val key = ControllerSessionKey(expectedSession, 0, imageWidth, imageHeight, expectedRotation)
                    if (!geometryGuard.onFrameCaptured(key, expectedEpoch, seq, nowMono)) {
                        return@synchronized
                    }
                    check(NativeFrameBridge.publish(expectedSession, imageWidth, imageHeight, pixels)) {
                        "Unable to publish native capture frame"
                    }
                    TapRuntimeTelemetry.collector.onFrameObserved(displayId = 0, frameChanged = true, nowMs = nowMono)
                    frame = Frame(
                        width = imageWidth,
                        height = imageHeight,
                        bgr = pixels,
                        timestamp = nowMono,
                        wallTimestamp = nowWall,
                        orientation = expectedRotation,
                        geometryEpoch = expectedEpoch,
                        session = expectedSession,
                    )
                }
            } catch (error: Exception) {
                handler.post { if (reader === source) stopCapture(error.message ?: "Screen capture failed") }
            }
        }, Handler(checkNotNull(captureThread).looper))
        return images
    }

    private fun resizeCapture(newWidth: Int, newHeight: Int, newRotation: Int) {
        val currentDisplay = display ?: return
        if (newWidth == width && newHeight == height && newRotation == rotation) return
        try {
            require(newWidth in 1..4096 && newHeight in 1..4096 &&
                newWidth.toLong() * newHeight <= 4_194_304) { "Unsupported capture dimensions" }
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
                val newKey = ControllerSessionKey(nextSession, 0, newWidth, newHeight, newRotation)
                val directive = geometryGuard.onGeometryChanged(newKey)
                val nextEpoch = directive.geometryEpoch
                frameSequence = 0L
                sessionStartedAtMs = SystemClock.elapsedRealtime()
                teardown.activate(nextEpoch)
                healthTracker.activateSession(nextSession, nextEpoch)
                val replacement = createReader(newWidth, newHeight, newRotation, nextSession, nextEpoch)
                try {
                    currentDisplay.resize(newWidth, newHeight, metrics().densityDpi)
                    width = newWidth
                    height = newHeight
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
                }
                if (ownedCapture) {
                    LocalInputService.instance?.cancelAndDiscardPending("Screen capture stopped; touch sequence cancelled")
                }
            },
            onDetachListeners = {
                oldProjection?.unregisterCallback(callback)
                oldReader?.setOnImageAvailableListener(null, null)
            },
            onCloseReaderAndDisplay = {
                // Detach surface & release VirtualDisplay BEFORE closing ImageReader to avoid
                // abandoned BufferQueue producer errors, and ensure WakeLock always releases.
                runCatching { oldDisplay?.surface = null }
                runCatching { oldDisplay?.release() }
                runCatching { oldReader?.close() }
                runCatching { oldThread?.quitSafely() }
                runCatching { oldProjection?.stop() }
                wakeLock.release()
                width = 0
                height = 0
                rotation = 0
                frameSequence = 0L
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
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = error,
                recoveryNote = "Local screen capture interrupted: $error",
            )
        } else {
            BackgroundPiRecoveryManager.cancelActiveRecovery("local_capture_disconnected")
        }
        release()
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

    internal fun currentHealthReport(): CaptureHealthReport = synchronized(frameLock) {
        val current = frame
        healthTracker.evaluate(
            nowMs = SystemClock.elapsedRealtime(),
            input = CaptureHealthInput(
                sessionGeneration = geometryGuard.geometryEpoch,
                permissionAlive = projection != null,
                serviceAlive = display != null,
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame || current == null,
                sessionStartedAtMs = sessionStartedAtMs,
                lastFrameSequence = frameSequence,
                lastFrameAtMs = current?.timestamp ?: 0L,
                lastFrameWallMs = current?.wallTimestamp ?: 0L,
                liveProbeHealthy = display != null && reader != null,
                permissionError = lastError ?: "",
            ),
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

        fun latestFrame(): Frame = frame ?: error("No screen capture frame available")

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
            val frameAge = report?.frameAgeMs ?: (current?.let { SystemClock.elapsedRealtime() - it.timestamp } ?: -1L)
            return JSObject()
                .put("active", active != null)
                .put("requesting", requested)
                .put("session", active?.captureSession ?: -1)
                .put("width", current?.width ?: 0)
                .put("height", current?.height ?: 0)
                .put("orientation", active?.rotation ?: 0)
                .put("geometryEpoch", active?.geometryGuard?.geometryEpoch ?: 0L)
                .put("awaitingFreshFrame", active?.geometryGuard?.awaitingFreshFrame ?: true)
                .put("lastFrameAtMs", current?.timestamp ?: 0L)
                .put("lastFrameWallMs", current?.wallTimestamp ?: 0L)
                .put("frameAgeMs", frameAge)
                .put("healthState", (report?.state ?: lastHealthState).name)
                .put("recoveryAction", (report?.recoveryAction ?: lastRecoveryAction).name)
                .put("wakeLockHeld", active?.wakeLock?.isHeld ?: false)
                .put("error", lastError ?: "")
        }
    }
}
