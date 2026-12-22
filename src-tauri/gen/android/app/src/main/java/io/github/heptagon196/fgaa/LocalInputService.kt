package io.github.heptagon196.fgaa

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Display
import android.view.accessibility.AccessibilityEvent

/** Default-display input boundary. Observes window-state package changes only (no UI tree inspection). */
class LocalInputService : AccessibilityService() {
    companion object { @Volatile var instance: LocalInputService? = null; private set }
    private val main = Handler(Looper.getMainLooper())
    private val overlayHost by lazy { AccessibilityOverlayHost(this) }
    fun refreshRunControls() { RunControlsCoordinator.refresh() }
    private var pending: ((String?) -> Unit)? = null
    private var timeout: Runnable? = null
    private var generation = 0L
    private data class Contact(val point: TouchPoint, val stroke: GestureDescription.StrokeDescription)
    private val contacts = linkedMapOf<Int, Contact>()
    private var touchWidth = 0
    private var touchHeight = 0
    private var touchOrientation = -1
    private var fault: String? = null
    private var draining = false
    private var releaseInFlight = false
    private val releaseWaiters = mutableListOf<(String?) -> Unit>()

    fun health() = app.tauri.plugin.JSObject().put("heldContacts", contacts.size)
        .put("pending", pending != null || draining).put("fault", fault ?: "")
        .put("orientation", runCatching { rotation() }.getOrDefault(0))

    override fun onServiceConnected() {
        instance = this
        RunControlsCoordinator.registerAccessibilityHost(overlayHost)
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        if (LocalShizukuCapture.active()) return
        val pkg = event.packageName?.toString()?.trim().orEmpty()
        val cls = event.className?.toString()?.trim().orEmpty()
        if (OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(packageName, pkg, cls)) return
        RunControlsCoordinator.updateForegroundPackage(pkg)
    }
    override fun onInterrupt() {
        NativeFgaBridge.stopActiveTask()
        finish("Accessibility service interrupted")
    }
    override fun onDestroy() {
        // Revoke availability before stopping: a queued task may begin while
        // requestStop runs and must not bind to this departing service.
        if (instance === this) instance = null
        NativeFgaBridge.stopActiveTask()
        RunControlsCoordinator.unregisterAccessibilityHost(overlayHost)
        finish("Accessibility service disconnected")
        contacts.clear()
        touchWidth = 0
        touchHeight = 0
        touchOrientation = -1
        super.onDestroy()
    }

    fun dimensions(): DisplayMetrics {
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: error("Default display unavailable")
        return DisplayMetrics().also { display.getRealMetrics(it) }
    }

    fun rotation(): Int {
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: error("Default display unavailable")
        return display.rotation
    }

    /**
     * Immediately discard any pending (queued/in-flight) gesture and cancel held contacts on the
     * default display when display geometry, orientation, or capture state changes mid-touch.
     */
    fun cancelAndDiscardPending(reason: String, onDone: (String?) -> Unit = {}) {
        main.post {
            if (instance !== this) { onDone(null); return@post }
            TapRuntimeTelemetry.collector.onTouchesCancelled(0, android.os.SystemClock.elapsedRealtime())
            if (pending != null) {
                generation += 1
                timeout?.let { main.removeCallbacks(it) }
                timeout = null
                val dropped = pending
                pending = null
                dropped?.invoke(reason)
            }
            touchWidth = 0
            touchHeight = 0
            touchOrientation = -1
            if (contacts.isNotEmpty()) {
                releaseWaiters.add(onDone)
                draining = true
                drainIfIdle()
            } else {
                RunControlsCoordinator.setAccessibilityInputActive(false)
                onDone(null)
            }
        }
    }

    fun gesture(args: LocalGestureArgs, result: (String?) -> Unit) {
        main.post {
            if (instance !== this) { result("Accessibility service disconnected"); return@post }
            if (draining) { result("Touch release is in progress"); return@post }
            if (fault != null) { result("Input state uncertain; release touches or re-enable the service"); return@post }
            if (pending != null || contacts.isNotEmpty()) { result("Another input gesture is still running"); return@post }
            val size = try { dimensions() } catch (error: Exception) { result(error.message ?: "Default display unavailable"); return@post }
            val invalid = LocalGestureValidation.error(args, size.widthPixels, size.heightPixels)
            if (invalid != null) { result(invalid); return@post }
            val path = Path().apply {
                moveTo(args.x.toFloat(), args.y.toFloat())
                if (args.x != args.endX || args.y != args.endY) lineTo(args.endX.toFloat(), args.endY.toFloat())
            }
            val description = GestureDescription.Builder().addStroke(
                GestureDescription.StrokeDescription(path, 0, args.durationMs.toLong())
            ).build()
            val token = ++generation
            pending = result
            val deadline = Runnable { finish("Input gesture timed out", token) }
            timeout = deadline
            main.postDelayed(deadline, args.durationMs.toLong() + 2000)
            dispatchProtected(description, token, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) { finish(null, token) }
                override fun onCancelled(gestureDescription: GestureDescription?) { finish("Input gesture cancelled", token, true) }
            })
        }
    }

    fun touch(args: LocalTouchArgs, result: (String?) -> Unit) {
        main.post {
            if (instance !== this) { result("Accessibility service disconnected"); return@post }
            if (draining) { result("Touch release is in progress"); return@post }
            val size = try { dimensions() } catch (error: Exception) { result(error.message ?: "Default display unavailable"); return@post }
            val currentRotation = try { rotation() } catch (error: Exception) { result(error.message ?: "Default display unavailable"); return@post }

            if (args.requiresCapture) {
                if (args.inputGeneration > 0 && !NativeFrameBridge.authorized(args.captureSession, args.inputGeneration)) {
                    result("Native input permission was revoked"); return@post
                }
                val validation = LocalCaptureService.validateInput(
                    captureSession = args.captureSession,
                    displayId = args.displayId,
                    width = args.width,
                    height = args.height,
                    orientation = currentRotation,
                )
                if (validation is GeometryValidation.Rejected) {
                    if (contacts.isNotEmpty()) {
                        releaseWaiters.add { /* best-effort cleanup */ }
                        draining = true
                        drainIfIdle()
                    }
                    result(validation.reason); return@post
                }
            }
            if (fault != null) { result("Input state uncertain; release touches or re-enable the service"); return@post }
            if (Build.VERSION.SDK_INT < 26) { result("Continuous touch requires Android 8 or later"); return@post }
            if (pending != null) { result("Another input gesture is still running"); return@post }
            if (contacts.isNotEmpty() &&
                (touchWidth != size.widthPixels || touchHeight != size.heightPixels || touchOrientation != currentRotation)
            ) {
                touchWidth = 0
                touchHeight = 0
                touchOrientation = -1
                releaseWaiters.add { /* lift held contacts cleanly */ }
                draining = true
                drainIfIdle()
                result("Display geometry or orientation changed; touch sequence cancelled")
                return@post
            }
            val invalid = LocalTouchValidation.error(args, size.widthPixels, size.heightPixels,
                contacts.mapValues { it.value.point }, GestureDescription.getMaxStrokeCount())
            if (invalid != null) { result(invalid); return@post }
            // Maa also emits MOVE samples for a timed press. Android rejects a
            // continued gesture with no motion/down/up events. Keep the existing
            // stroke identity so the next real move or release can continue it.
            if (args.method == 7 && contacts[args.contact]?.point == TouchPoint(args.x, args.y)) {
                result(null)
                return@post
            }
            val next = linkedMapOf<Int, Contact>()
            val builder = GestureDescription.Builder()
            // Android requires the first sample of a continuation to contain only old pointers.
            val newPointerDelay = if (args.method == 6 && contacts.isNotEmpty()) 1L else 0L
            val stepDuration = newPointerDelay + 1
            try {
                // Every held pointer must continue in every submitted gesture, even if stationary.
                for ((id, previous) in contacts) {
                    val point = if (id == args.contact && args.method == 7) TouchPoint(args.x, args.y) else previous.point
                    val path = Path().apply {
                        moveTo(previous.point.x.toFloat(), previous.point.y.toFloat())
                        if (point != previous.point) lineTo(point.x.toFloat(), point.y.toFloat())
                    }
                    val keep = !(id == args.contact && args.method == 8)
                    val stroke = previous.stroke.continueStroke(path, 0, stepDuration, keep)
                    builder.addStroke(stroke)
                    if (keep) next[id] = Contact(point, stroke)
                }
                if (args.method == 6) {
                    val point = TouchPoint(args.x, args.y)
                    val stroke = GestureDescription.StrokeDescription(Path().apply {
                        moveTo(point.x.toFloat(), point.y.toFloat())
                    }, newPointerDelay, 1, true)
                    builder.addStroke(stroke)
                    next[args.contact] = Contact(point, stroke)
                }
                val token = ++generation
                pending = result
                timeout = Runnable { finish("Continuous touch timed out", token) }.also { main.postDelayed(it, 2001) }
                dispatchProtected(builder.build(), token, object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        if (token != generation) return
                        contacts.clear(); contacts.putAll(next)
                        touchWidth = size.widthPixels
                        touchHeight = size.heightPixels
                        touchOrientation = currentRotation
                        TapRuntimeTelemetry.collector.onTouchEvent(
                            displayId = 0,
                            contact = args.contact,
                            method = args.method,
                            x = args.x,
                            y = args.y,
                            nowMs = android.os.SystemClock.elapsedRealtime(),
                            connectionMode = TapConnectionMode.NORMAL,
                            focusState = TapFocusState.UNKNOWN,
                        )
                        finish(null, token)
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        TapRuntimeTelemetry.collector.onTouchesCancelled(0, android.os.SystemClock.elapsedRealtime())
                        finish("Continuous touch cancelled", token, true)
                    }
                }) {
                    // Keep the submitted continuation for release even if its callback is lost.
                    contacts.clear(); contacts.putAll(next)
                    touchWidth = size.widthPixels
                    touchHeight = size.heightPixels
                    touchOrientation = currentRotation
                }
            } catch (error: Exception) {
                if (pending == null) result(error.message ?: "Continuous touch failed")
                else finish(error.message ?: "Continuous touch failed")
            }
        }
    }

    /** Drain the current callback first; block new input until all held pointers are released. */
    fun releaseWhenIdle(allowed: () -> Boolean = { true }, result: (String?) -> Unit) {
        main.post {
            if (!allowed()) { result(null); return@post }
            releaseWaiters.add(result)
            draining = true
            drainIfIdle()
        }
    }

    private fun drainIfIdle() {
        if (!draining || pending != null || releaseInFlight) return
        releaseInFlight = true
        releaseTouches { error ->
            releaseInFlight = false
            draining = false
            val callbacks = releaseWaiters.toList()
            releaseWaiters.clear()
            callbacks.forEach { it(error) }
        }
    }

    private fun releaseTouches(result: (String?) -> Unit) {
        main.post {
            if (instance !== this) { result("Accessibility service disconnected"); return@post }
            if (pending != null) { result("Wait for pending input before releasing touches"); return@post }
            if (contacts.isEmpty()) {
                result(if (fault == null) null else "Input state uncertain; re-enable the accessibility service")
                return@post
            }
            if (Build.VERSION.SDK_INT < 26) { result("Continuous touch requires Android 8 or later"); return@post }
            try {
                val builder = GestureDescription.Builder()
                for (previous in contacts.values) {
                    val path = Path().apply { moveTo(previous.point.x.toFloat(), previous.point.y.toFloat()) }
                    builder.addStroke(previous.stroke.continueStroke(path, 0, 1, false))
                }
                val token = ++generation
                pending = result
                timeout = Runnable { finish("Touch release timed out", token) }.also { main.postDelayed(it, 2001) }
                dispatchProtected(builder.build(), token, object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        if (token != generation) return
                        contacts.clear()
                        touchWidth = 0
                        touchHeight = 0
                        touchOrientation = -1
                        finish(null, token)
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) { finish("Touch release cancelled", token, true) }
                })
            } catch (error: Exception) {
                if (pending == null) result(error.message ?: "Touch release failed")
                else finish(error.message ?: "Touch release failed")
            }
        }
    }

    private fun dispatchProtected(description: GestureDescription, token: Long,
                                  callback: GestureResultCallback, accepted: () -> Unit = {}) {
        try {
            RunControlsCoordinator.prepareGestureInput(description) {
                if (token == generation && pending != null && instance === this) {
                    try {
                        if (dispatchGesture(description, callback, main)) accepted()
                        else finish("Android rejected the input gesture", token)
                    } catch (error: Exception) { finish(error.message ?: "Input gesture failed", token) }
                }
            }
        } catch (error: Exception) { finish(error.message ?: "Unable to prepare input", token) }
    }

    private fun finish(error: String?, token: Long = generation, systemCancelled: Boolean = false) {
        if (token != generation) return
        generation += 1
        timeout?.let { main.removeCallbacks(it) }
        timeout = null
        if (systemCancelled) {
            contacts.clear()
            touchWidth = 0
            touchHeight = 0
            touchOrientation = -1
        }
        fault = if (systemCancelled) null else error
        val callback = pending
        pending = null
        RunControlsCoordinator.setAccessibilityInputActive(fault == null && contacts.isNotEmpty())
        callback?.invoke(error)
        drainIfIdle()
    }
}
