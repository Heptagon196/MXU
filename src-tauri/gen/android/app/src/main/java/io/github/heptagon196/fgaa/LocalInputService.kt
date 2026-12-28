package io.github.heptagon196.fgaa

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Path
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.DisplayMetrics
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo

/**
 * Default-display input boundary.
 * Observes window-state and interactive window changes only to track the active foreground
 * application package on Display 0 (reads only root `packageName`, never inspects UI trees or text).
 */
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
    private val activityLookupCache = object : LinkedHashMap<String, Boolean>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean = size > 64
    }
    // All tracker and retry state is confined to the accessibility service's main looper.
    private val foregroundTracker = AccessibilityForegroundTracker()
    internal var gameWindowId: Int? = null
        private set
    internal var surfacePill: GameWindowPill? = null
    private var checksRemaining = 0
    private val postEventRecheckRunnable = Runnable {
        checksRemaining--
        syncForegroundFromInteractiveWindows(trigger = "post_event_recheck")
    }
    private var screenReceiverRegistered = false
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (LocalShizukuCapture.active() || LocalCaptureService.instance == null) return
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    RunControlsCoordinator.updateScreenPowerState(screenInteractive = false, screenLocked = true)
                }
                Intent.ACTION_USER_PRESENT, Intent.ACTION_SCREEN_ON -> {
                    val interactive = runCatching {
                        getSystemService(PowerManager::class.java)?.isInteractive ?: true
                    }.getOrDefault(true)
                    val locked = runCatching {
                        getSystemService(KeyguardManager::class.java)?.isKeyguardLocked ?: false
                    }.getOrDefault(false)
                    if (interactive && !locked) {
                        syncForegroundFromInteractiveWindows(resetTracker = false, trigger = "screen_unlock")
                    } else {
                        RunControlsCoordinator.updateScreenPowerState(screenInteractive = interactive, screenLocked = locked)
                    }
                }
            }
        }
    }

    fun health() = app.tauri.plugin.JSObject().put("heldContacts", contacts.size)
        .put("pending", pending != null || draining).put("fault", fault ?: "")
        .put("orientation", runCatching { rotation() }.getOrDefault(0))

    override fun onServiceConnected() {
        instance = this
        if (!screenReceiverRegistered) {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            runCatching {
                if (Build.VERSION.SDK_INT >= 33) {
                    registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    registerReceiver(screenReceiver, filter)
                }
                screenReceiverRegistered = true
            }
        }
        RunControlsCoordinator.registerAccessibilityHost(overlayHost)
        val info = runCatching { serviceInfo }.getOrNull()
        android.util.Log.i(
            "FGAA",
            "LocalInputService connected flags=${info?.flags ?: -1} eventTypes=${info?.eventTypes ?: -1}",
        )
        if (!LocalShizukuCapture.active() && LocalCaptureService.instance != null) {
            syncForegroundFromInteractiveWindows(resetTracker = true, trigger = "service_connected")
        }
    }

    private fun isRegisteredActivity(pkg: String, cls: String): Boolean {
        if (pkg.isEmpty() || cls.isEmpty() || !cls.contains('.')) return false
        if (cls.startsWith("android.widget.") || cls.startsWith("android.view.") || cls.startsWith("android.app.")) {
            return false
        }
        val key = "$pkg/$cls"
        activityLookupCache[key]?.let { return it }
        val resolved = runCatching {
            packageManager.getActivityInfo(ComponentName(pkg, cls), 0)
            true
        }.getOrDefault(false)
        activityLookupCache[key] = resolved
        return resolved
    }

    private fun readRootPackageOnly(window: AccessibilityWindowInfo): String? {
        val root = runCatching { window.root }.getOrNull() ?: return null
        return try {
            root.packageName?.toString()?.trim()?.takeIf { it.isNotEmpty() }
        } finally {
            if (Build.VERSION.SDK_INT < 33) {
                @Suppress("DEPRECATION")
                runCatching { root.recycle() }
            }
        }
    }

    private fun snapshotInteractiveWindows(rechecking: Boolean = false): List<OverlayVisibilityPolicy.ObservedA11yWindow> {
        val rawWindows = runCatching { windows }.getOrNull().orEmpty()
        val rect = Rect()
        val result = ArrayList<OverlayVisibilityPolicy.ObservedA11yWindow>(rawWindows.size)
        for (w in rawWindows) {
            val displayId = if (Build.VERSION.SDK_INT >= 30) {
                runCatching { w.displayId }.getOrDefault(Display.DEFAULT_DISPLAY)
            } else {
                Display.DEFAULT_DISPLAY
            }
            val type = w.type
            val focused = w.isFocused
            val active = w.isActive
            val pip = if (Build.VERSION.SDK_INT >= 26) w.isInPictureInPictureMode else false
            // Only query root packageName for Display-0 application windows (or focused system windows)
            // to keep Binder overhead minimal and never inspect UI trees.
            val pkg = if (displayId == Display.DEFAULT_DISPLAY &&
                (type == AccessibilityWindowInfo.TYPE_APPLICATION ||
                    (type == AccessibilityWindowInfo.TYPE_SYSTEM && focused))
            ) {
                readRootPackageOnly(w)
            } else {
                null
            }
            val title = if (type == AccessibilityWindowInfo.TYPE_SYSTEM && focused) w.title?.toString()?.trim() else null
            rect.setEmpty()
            runCatching { w.getBoundsInScreen(rect) }
            if (Build.VERSION.SDK_INT >= 34 && surfacePill?.matchesPill(w.id, pkg, rect) == true) continue
            result.add(
                OverlayVisibilityPolicy.ObservedA11yWindow(
                    id = w.id,
                    type = type,
                    displayId = displayId,
                    layer = w.layer,
                    isFocused = focused,
                    isActive = active,
                    isInPictureInPicture = pip,
                    packageName = pkg,
                    title = title,
                    widthPx = rect.width().coerceAtLeast(0),
                    heightPx = rect.height().coerceAtLeast(0),
                    leftPx = rect.left,
                    topPx = rect.top,
                ),
            )
        }
        // Some ROMs temporarily omit the app from getWindows() during rotation. Query only
        // the active root's identity on a delayed retry. Never treat our overlay as an app.
        val hasKnownFocus = result.any {
            it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.displayId == 0 && it.isFocused && it.packageName != null
        }
        if (rechecking && !hasKnownFocus) {
            val root = runCatching { rootInActiveWindow }.getOrNull() ?: return result
            try {
                val pkg = root.packageName?.toString()?.trim().orEmpty()
                val id = root.windowId
                val index = result.indexOfFirst { it.id == id }
                if (index >= 0) {
                    val window = result[index]
                    if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION && window.packageName == null) {
                        result[index] = window.copy(packageName = pkg)
                    }
                } else if (id >= 0 && OverlayVisibilityPolicy.isFgoPackage(pkg) &&
                    result.none { it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.displayId == 0 }
                ) {
                    if (Build.VERSION.SDK_INT >= 30) {
                        val active = runCatching { root.window }.getOrNull() ?: return result
                        if (active.displayId != Display.DEFAULT_DISPLAY || active.isInPictureInPictureMode ||
                            active.type != AccessibilityWindowInfo.TYPE_APPLICATION
                        ) return result
                    }
                    result.add(OverlayVisibilityPolicy.ObservedA11yWindow(
                        id, AccessibilityWindowInfo.TYPE_APPLICATION, isActive = true, packageName = pkg,
                    ))
                }
            } finally {
                if (Build.VERSION.SDK_INT < 33) {
                    @Suppress("DEPRECATION")
                    root.recycle()
                }
            }
        }
        return result
    }

    internal fun syncForegroundFromInteractiveWindows(
        resetTracker: Boolean = false,
        trigger: String = "sync",
    ) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { syncForegroundFromInteractiveWindows(resetTracker, trigger) }
            return
        }
        if (resetTracker) {
            foregroundTracker.reset()
            gameWindowId = null
        }
        val inactive = instance !== this || LocalShizukuCapture.active() || LocalCaptureService.instance == null
        if (resetTracker || inactive) {
            main.removeCallbacks(postEventRecheckRunnable)
            checksRemaining = 0
        }
        if (!inactive) readForeground(null, trigger)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || LocalShizukuCapture.active() || LocalCaptureService.instance == null) return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOWS_CHANGED -> readForeground(null, "windows")
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> readForeground(event, "event")
        }
    }

    private fun readForeground(event: AccessibilityEvent?, trigger: String) {
        val interactive = runCatching {
            getSystemService(PowerManager::class.java)?.isInteractive ?: true
        }.getOrDefault(true)
        val locked = runCatching {
            getSystemService(KeyguardManager::class.java)?.isKeyguardLocked ?: false
        }.getOrDefault(false)
        if (locked || !interactive) {
            main.removeCallbacks(postEventRecheckRunnable)
            checksRemaining = 0
            RunControlsCoordinator.updateScreenPowerState(interactive, locked)
            return
        }
        val checking = trigger == "post_event_recheck"
        val decision = if (event == null) {
            foregroundTracker.onWindowsChanged(snapshotInteractiveWindows(rechecking = checking))
        } else {
            readWindowEvent(event) ?: return
        }
        val pkg = decision.resolvedPackage
        val previousId = gameWindowId
        gameWindowId = if (Build.VERSION.SDK_INT >= 34 && OverlayVisibilityPolicy.isFgoPackage(pkg)) {
            val metrics = dimensions()
            OverlayVisibilityPolicy.attachmentWindowId(
                Build.VERSION.SDK_INT, foregroundTracker.confirmedWindow, pkg, metrics.widthPixels, metrics.heightPixels,
            )
        } else null
        if (decision.shouldUpdate || pkg != RunControlsCoordinator.currentForegroundPackage()) {
            android.util.Log.i("FGAA", "LocalInputService foreground -> '$pkg' ($trigger/${decision.reason})")
        }
        // Propagate unlock and explicit timeout clears even when the package hasn't changed.
        RunControlsCoordinator.updateForegroundState(pkg, interactive, locked)
        // Unity can replace its window without changing the foreground package.
        if (previousId != gameWindowId && !decision.shouldUpdate) RunControlsCoordinator.refresh()
        val retryAttach = RunControlsCoordinator.shouldShowForForeground() &&
            !RunControlsCoordinator.isShowing() && !RunControlsCoordinator.isOverlayTemporarilyHidden() &&
            !NativeFgaBridge.isOverlayHidden()
        if (checking) {
            if (retryAttach) RunControlsCoordinator.refresh()
            if (checksRemaining == 0 && decision.recheck && OverlayVisibilityPolicy.isFgoPackage(pkg)) {
                checksRemaining = 1 // Uncertainty began mid-burst. Keep checking until its deadline.
            }
            if (checksRemaining > 0) main.postDelayed(postEventRecheckRunnable, 280L)
        } else if ((decision.recheck || retryAttach) && checksRemaining == 0) {
            // Don't postpone a pending check as more events arrive during rotation.
            checksRemaining = 4
            main.postDelayed(postEventRecheckRunnable, 120L)
        }
    }

    private fun readWindowEvent(event: AccessibilityEvent): AccessibilityForegroundTracker.Decision? {
        val pkg = event.packageName?.toString()?.trim().orEmpty()
        val cls = event.className?.toString()?.trim().orEmpty()
        val isFullScreen = event.isFullScreen
        val windowId = event.windowId
        val contentChangeTypes = event.contentChangeTypes
        val lowerCls = cls.lowercase()
        if (pkg == "com.android.systemui" && (lowerCls.contains("keyguard") || lowerCls.contains("bouncer"))) {
            RunControlsCoordinator.updateScreenPowerState(screenInteractive = true, screenLocked = true)
            return null
        }
        val known = if (!isFullScreen || pkg == packageName) isRegisteredActivity(pkg, cls) else null
        return foregroundTracker.onWindowStateChanged(
            eventPackage = pkg,
            eventClass = cls,
            windowId = windowId,
            isFullScreen = isFullScreen,
            isKnownActivity = known,
            contentChangeTypes = contentChangeTypes,
            interactiveWindows = snapshotInteractiveWindows(),
            eventTimeMs = event.eventTime,
        ).takeUnless { it.reason == "ignored_event" }
    }

    override fun onInterrupt() {
        NativeFgaBridge.stopActiveTask()
        finish("Accessibility service interrupted")
    }
    override fun onDestroy() {
        // Revoke availability before stopping: a queued task may begin while
        // requestStop runs and must not bind to this departing service.
        if (instance === this) instance = null
        main.removeCallbacks(postEventRecheckRunnable)
        foregroundTracker.reset()
        if (screenReceiverRegistered) {
            runCatching { unregisterReceiver(screenReceiver) }
            screenReceiverRegistered = false
        }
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
            RunControlsCoordinator.prepareGestureInput(
                gesture = description,
                onBlocked = { reason -> finish(reason, token) },
            ) {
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
