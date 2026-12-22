package io.github.heptagon196.fgaa

import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.ImageButton
import android.widget.LinearLayout
import kotlin.math.roundToInt

/** Small floating overlay hosted on either AccessibilityOverlayHost or ServiceOverlayHost. */
internal class RunControls(private val host: OverlayHost) {
    private val context = host.context
    private var destroyed = false
    private val launcher = OverlayLauncher(host) { refresh() }
    private val windows = context.getSystemService(WindowManager::class.java)
    private val preferences = context.getSharedPreferences("run-controls", 0)
    @Volatile private var panel: View? = null
    @Volatile private var panelBounds: OverlayBounds? = null
    private var pauseButton: ImageButton? = null
    private var expanded = false
    private var showingRunning = false
    private var showingDetection = false
    private var showingPipeline = false
    private data class PipelineTask(val instance: String, val taskId: Long)
    private var pipelineTask: PipelineTask? = null
    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
    private var inputHidden = false
    @Volatile private var barrierHidden = false
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    val isShowing: Boolean get() = panel != null
    val isDetecting: Boolean get() = launcher.isDetecting
    fun currentScreenBounds(): OverlayBounds? = panelBounds
    fun displayDensity(): Float = context.resources.displayMetrics.density

    private val pollTask = object : Runnable {
        override fun run() {
            if (destroyed) return
            worker.execute {
                val result = runCatching { NativeFgaBridge.overlayTask()?.let { org.json.JSONObject(it) } }.getOrNull()
                main.post {
                    if (destroyed) return@post
                    if (result != null) {
                        val next = if (result.has("taskId")) PipelineTask(result.getString("instanceId"), result.getLong("taskId")) else null
                        if (pipelineTask != next) { pipelineTask = next; refresh() }
                    }
                    main.postDelayed(this, 500)
                }
            }
        }
    }
    init { main.post(pollTask) }
    private val restoreInput = Runnable { inputHidden = false; refresh() }

    /** Called by [RunControlsCoordinator] on the main thread for Shizuku anti-self-tap hiding/restoring. */
    fun setBarrierHidden(hidden: Boolean) {
        barrierHidden = hidden
        if (hidden) hide() else refresh()
    }

    fun prepareInput(gesture: android.accessibilityservice.GestureDescription, action: () -> Unit) {
        main.removeCallbacks(restoreInput)
        val view = panel
        val location = IntArray(2)
        view?.getLocationOnScreen(location)
        val overlaps = view != null && (0 until gesture.strokeCount).any { index ->
            val bounds = android.graphics.RectF()
            gesture.getStroke(index).path.computeBounds(bounds, true)
            // Include zero-length taps and every point along a swipe.
            bounds.right >= location[0] && bounds.left <= location[0] + view.width &&
                bounds.bottom >= location[1] && bounds.top <= location[1] + view.height
        }
        if (overlaps) {
            inputHidden = true
            hide()
            // Window removal and InputDispatcher's window list propagate separately.
            // Allow that propagation before starting the first overlapping pointer.
            main.postDelayed({ action() }, 100)
        } else action()
    }
    fun setInputActive(active: Boolean) {
        main.removeCallbacks(restoreInput)
        if (!active && inputHidden) main.postDelayed(restoreInput, 100)
    }
    private val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
        host.windowType,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
        PixelFormat.TRANSLUCENT
    ).apply { gravity = Gravity.TOP or Gravity.LEFT }

    private fun dp(value: Int) = (value * context.resources.displayMetrics.density).roundToInt()

    private fun updateBoundsSnapshot(view: View?) {
        if (view == null) {
            panelBounds = null
            return
        }
        val loc = IntArray(2)
        view.getLocationOnScreen(loc)
        val w = if (view.width > 0) view.width else view.measuredWidth
        val h = if (view.height > 0) view.height else view.measuredHeight
        if (w > 0 && h > 0) {
            panelBounds = OverlayBounds(loc[0], loc[1], loc[0] + w, loc[1] + h)
        } else {
            panelBounds = OverlayBounds(params.x, params.y, params.x + w, params.y + h)
        }
    }

    // Always called on the main thread, reading current execution state.
    fun refresh() {
        if (destroyed || !host.isAlive()) { hide(); return }
        val detecting = launcher.isDetecting
        val pipelineOnly = !detecting && !NativeFgaBridge.isRunning() && pipelineTask != null
        val running = detecting || NativeFgaBridge.isRunning()
        if (inputHidden || barrierHidden || NativeFgaBridge.isOverlayHidden()) { hide(); return }
        if (!RunControlsCoordinator.shouldShowForForeground()) { hide(); return }
        val paused = running && !detecting && NativeFgaBridge.isPaused()
        if (panel != null && (expanded != paused || showingRunning != running || showingDetection != detecting || showingPipeline != pipelineOnly)) hide()
        if (panel != null) { refreshPauseButton(); return }
        expanded = paused
        showingRunning = running
        showingDetection = detecting
        showingPipeline = pipelineOnly
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(2), dp(2), dp(2), dp(2))
        }
        fun button(label: Int, icon: Int, action: () -> Unit) = ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(56), dp(48))
            contentDescription = context.getString(label)
            setImageResource(icon)
            imageTintList = android.content.res.ColorStateList.valueOf(Color.WHITE)
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = GradientDrawable().apply {
                setColor(if (label == R.string.task_stop) Color.rgb(207, 102, 121) else Color.rgb(45, 48, 56))
                cornerRadius = dp(28).toFloat()
            }
            setOnClickListener { action() }
        }
        val grip = if (detecting) {
            button(R.string.overlay_cancel_detection, R.drawable.fgaa_stop) { launcher.cancelDetection() }
        } else if (pipelineOnly) {
            button(R.string.task_stop, R.drawable.fgaa_stop) {
                pipelineTask?.let { task -> worker.execute { NativeFgaBridge.stopOverlayTask(task.instance, task.taskId) } }
            }
        } else if (running) {
            button(R.string.task_pause, R.drawable.fgaa_pause) { NativeFgaBridge.togglePause() }
        } else {
            button(R.string.overlay_start, R.drawable.fgaa_play) { launcher.show() }
        }
        pauseButton = if (running && !detecting) grip else null
        refreshPauseButton()
        var originX = 0; var originY = 0; var downX = 0f; var downY = 0f
        var dragging = false
        val slop = android.view.ViewConfiguration.get(context).scaledTouchSlop
        grip.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    originX = params.x; originY = params.y; downX = event.rawX; downY = event.rawY
                    dragging = false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - downX; val dy = event.rawY - downY
                    if (dx * dx + dy * dy > slop * slop) dragging = true
                    if (dragging) {
                        params.x = originX + dx.roundToInt()
                        params.y = originY + dy.roundToInt()
                        clamp(row)
                        windows.updateViewLayout(row, params)
                        updateBoundsSnapshot(row)
                    }
                }
                MotionEvent.ACTION_UP -> {
                    if (dragging) {
                        savePosition()
                        updateBoundsSnapshot(row)
                    } else if (grip.isEnabled) grip.performClick()
                }
                MotionEvent.ACTION_CANCEL -> if (dragging) {
                    savePosition()
                    updateBoundsSnapshot(row)
                }
            }
            true
        }
        row.addView(grip)
        // Like FGA, expose stop actions only after pausing. Running leaves a
        // single draggable button instead of covering a wide recognition region.
        if (paused) {
            row.addView(button(R.string.task_stop, R.drawable.fgaa_stop) { NativeFgaBridge.stopActiveTask() })
        }
        row.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            if (panel === v) updateBoundsSnapshot(v)
        }
        params.x = preferences.getInt("x", dp(8)); params.y = preferences.getInt("y", dp(64))
        row.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        clamp(row)
        try {
            windows.addView(row, params)
            panel = row
            updateBoundsSnapshot(row)
        } catch (error: Exception) {
            panel = null
            panelBounds = null
            android.util.Log.w("FGAA", "Unable to show run controls", error)
        }
    }

    private fun clamp(view: View) {
        val size = host.dimensions()
        params.x = params.x.coerceIn(0, (size.widthPixels - view.measuredWidth).coerceAtLeast(0))
        // WindowManager applies the actual system-bar bounds. A fixed bottom
        // reserve leaves an unreachable strip even when those bars are hidden.
        params.y = params.y.coerceIn(0, (size.heightPixels - view.measuredHeight).coerceAtLeast(0))
    }
    private fun savePosition() { preferences.edit().putInt("x", params.x).putInt("y", params.y).apply() }
    private fun refreshPauseButton() {
        pauseButton?.apply {
            isEnabled = !NativeFgaBridge.isPausePending()
            alpha = if (isEnabled && NativeFgaBridge.isPaused()) 1f else 0.5f
            contentDescription = context.getString(if (NativeFgaBridge.isPausePending()) R.string.task_pause_pending
                else if (NativeFgaBridge.isPaused()) R.string.task_resume else R.string.task_pause)
            setImageResource(if (NativeFgaBridge.isPaused()) R.drawable.fgaa_play else R.drawable.fgaa_pause)
        }
    }
    private fun hide() {
        panel?.let { view ->
            savePosition()
            runCatching { windows.removeViewImmediate(view) }.onFailure { android.util.Log.w("FGAA", "Unable to remove run controls", it) }
        }
        panel = null
        panelBounds = null
        pauseButton = null
    }
    fun destroy() { destroyed = true; launcher.destroy(); main.removeCallbacks(pollTask); worker.shutdown(); main.removeCallbacks(restoreInput); hide() }
}
