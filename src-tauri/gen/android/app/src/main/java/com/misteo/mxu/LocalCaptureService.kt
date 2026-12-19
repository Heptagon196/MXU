package com.misteo.mxu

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
    data class Frame(val width: Int, val height: Int, val bgr: ByteArray, val timestamp: Long)
    private val handler = Handler(Looper.getMainLooper())
    private val frameLock = Any()
    private var captureThread: HandlerThread? = null
    private var projection: MediaProjection? = null
    private var reader: ImageReader? = null
    private var display: VirtualDisplay? = null
    private var width = 0
    private var height = 0
    private var sessionRequestId = -1
    private var captureSession = -1
    private val wakeLock by lazy { SessionWakeLock(this) }
    private val callback = object : MediaProjection.Callback() {
        override fun onStop() { stopCapture("Screen capture stopped by system") }
        override fun onCapturedContentResize(newWidth: Int, newHeight: Int) {
            resizeCapture(newWidth, newHeight)
        }
    }

    override fun onBind(intent: Intent?) = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop-task") { NativeFgaBridge.stopActiveTask(); return START_NOT_STICKY }
        if (intent?.action == "stop") { stopCapture(null); return START_NOT_STICKY }
        if (projection != null) return START_NOT_STICKY
        sessionRequestId = intent?.getIntExtra("requestId", -1) ?: -1
        try {
            val manager = getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
                NotificationChannel("fgaa_capture", getString(R.string.capture_name), NotificationManager.IMPORTANCE_LOW))
            val stop = PendingIntent.getService(this, 0, Intent(this, LocalCaptureService::class.java).setAction("stop"),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val stopTask = PendingIntent.getService(this, 1, Intent(this, LocalCaptureService::class.java).setAction("stop-task"),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, "fgaa_capture") else Notification.Builder(this)
            val notification = builder.setSmallIcon(R.mipmap.ic_launcher).setContentTitle(getString(R.string.capture_name))
                .setContentText(getString(R.string.capture_description)).setOngoing(true)
                .setContentIntent(open)
                .addAction(Notification.Action.Builder(null, getString(R.string.task_stop), stopTask).build())
                .addAction(Notification.Action.Builder(null, getString(R.string.capture_stop), stop).build()).build()
            if (Build.VERSION.SDK_INT >= 29) startForeground(2401, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            else startForeground(2401, notification)
            @Suppress("DEPRECATION")
            val consent = intent?.getParcelableExtra<Intent>("consent") ?: error("Screen capture consent missing")
            check(requested && intent.getIntExtra("requestId", -1) == requestId) { "Screen capture request cancelled" }
            captureSession = NativeFrameBridge.begin(0)
            check(captureSession >= 0) { "Stop the current capture before starting another" }
            instance = this
            val metrics = metrics()
            width = metrics.widthPixels; height = metrics.heightPixels
            projection = getSystemService(MediaProjectionManager::class.java).getMediaProjection(Activity.RESULT_OK, consent)
            projection!!.registerCallback(callback, handler)
            val worker = HandlerThread("FGAA capture").apply { start() }
            captureThread = worker
            val images = createReader(width, height)
            reader = images
            display = projection!!.createVirtualDisplay("FGAA capture", width, height, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, images.surface, null, handler)
            check(display != null) { "Unable to create capture display" }
            wakeLock.acquire()
            requested = false
            lastError = null
        } catch (error: Exception) { stopCapture(error.message ?: "Unable to start screen capture") }
        return START_NOT_STICKY
    }

    @Suppress("DEPRECATION")
    private fun metrics() = DisplayMetrics().also {
        getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(it)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // API 34+ reports the captured region, which can differ from the full display.
        if (Build.VERSION.SDK_INT < 34) {
            val size = metrics()
            resizeCapture(size.widthPixels, size.heightPixels)
        }
    }

    private fun createReader(newWidth: Int, newHeight: Int): ImageReader {
        val images = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 2)
        images.setOnImageAvailableListener({ source ->
            try {
                synchronized(frameLock) {
                    if (reader === source) source.acquireLatestImage()?.use { image ->
                        val plane = image.planes[0]
                        val next = Frame(image.width, image.height,
                            CapturePixels.bgr(plane.buffer, image.width, image.height, plane.rowStride, plane.pixelStride),
                            SystemClock.elapsedRealtime())
                        check(NativeFrameBridge.publish(captureSession, next.width, next.height, next.bgr)) { "Unable to publish native capture frame" }
                        frame = next
                    }
                }
            } catch (error: Exception) {
                handler.post { if (reader === source) stopCapture(error.message ?: "Screen capture failed") }
            }
        }, Handler(checkNotNull(captureThread).looper))
        return images
    }

    private fun resizeCapture(newWidth: Int, newHeight: Int) {
        val currentDisplay = display ?: return
        if (newWidth == width && newHeight == height) return
        try {
            require(newWidth in 1..4096 && newHeight in 1..4096 &&
                newWidth.toLong() * newHeight <= 4_194_304) { "Unsupported capture dimensions" }
            // A running action was planned against the old geometry. Preserve
            // capture consent, but never let that action continue after rotation.
            NativeFgaBridge.stopActiveTask()
            LocalInputService.instance?.releaseWhenIdle { error ->
                if (error != null) android.util.Log.w("FGAA", "Capture resize touch release failed: $error")
            }
            synchronized(frameLock) {
                frame = null
                val replacement = createReader(newWidth, newHeight)
                val oldReader = reader
                try {
                    currentDisplay.surface = null
                    currentDisplay.resize(newWidth, newHeight, metrics().densityDpi)
                    width = newWidth; height = newHeight
                    reader = replacement
                    currentDisplay.surface = replacement.surface
                } catch (error: Exception) {
                    replacement.setOnImageAvailableListener(null, null)
                    replacement.close()
                    throw error
                } finally {
                    oldReader?.setOnImageAvailableListener(null, null)
                    oldReader?.close()
                }
            }
            LocalInputService.instance?.refreshRunControls()
        } catch (error: Exception) { stopCapture(error.message ?: "Unable to resize screen capture") }
    }

    private fun release() {
        wakeLock.release()
        val ownedCapture = instance === this
        val oldProjection = projection
        projection = null
        oldProjection?.unregisterCallback(callback)
        display?.release(); display = null
        synchronized(frameLock) {
            reader?.setOnImageAvailableListener(null, null)
            reader?.close(); reader = null
            NativeFrameBridge.clear(captureSession)
            captureSession = -1
            if (instance === this) frame = null
        }
        captureThread?.quitSafely(); captureThread = null
        oldProjection?.stop()
        if (instance === this) instance = null
        if (ownedCapture) LocalInputService.instance?.releaseWhenIdle { error ->
            if (error != null) android.util.Log.w("FGAA", "Capture stopped; touch release failed: $error")
        }
        if (sessionRequestId == requestId) requested = false
    }

    fun stopCapture(error: String?) {
        if (sessionRequestId == requestId || instance === this) lastError = error
        release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
    override fun onDestroy() { release(); super.onDestroy() }

    companion object {
        @Volatile var instance: LocalCaptureService? = null; private set
        @Volatile var requested = false; private set
        @Volatile var requestId = 0; private set
        @Volatile private var frame: Frame? = null
        @Volatile private var lastError: String? = null
        fun begin(): Boolean {
            if (requested || instance != null) return false
            requestId++
            requested = true; lastError = null; frame = null
            return true
        }
        fun fail(error: String, token: Int = requestId) {
            if (token == requestId) { requested = false; lastError = error; frame = null }
        }
        fun cancel() { requestId++; requested = false; instance?.stopCapture(null) }
        fun latestFrame(): Frame = frame ?: error("No screen capture frame available")
        fun status(): JSObject {
            val current = frame
            return JSObject().put("active", instance != null).put("requesting", requested)
                .put("session", instance?.captureSession ?: -1)
                .put("width", current?.width ?: 0).put("height", current?.height ?: 0)
                .put("frameAgeMs", current?.let { SystemClock.elapsedRealtime() - it.timestamp } ?: -1)
                .put("error", lastError ?: "")
        }
    }
}
