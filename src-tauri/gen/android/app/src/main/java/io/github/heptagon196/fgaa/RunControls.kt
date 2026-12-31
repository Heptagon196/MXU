package io.github.heptagon196.fgaa

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.res.ColorStateList
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Pure JVM-testable paused-capsule status formatter (O-P1-4).
 * Resolves live counters/stop-after-run flags first, and during the first run (`completedRuns == 0`)
 * localizes `activePhase` (`battle`, `ap_regen`, `navigation`, `support`, `attention`, etc.) via
 * [OverlayStrings.phaseDisplayName] so raw snake_case code tokens never leak to the UI.
 */
internal object RunControlsStatusFormatter {
    private val HIDDEN_PHASES = setOf("idle", "paused", "running")

    fun formatPausedStatusSummary(s: OverlayStrings, live: OverlayLiveStatus): String? {
        val parts = mutableListOf<String>()
        if (live.completedRuns > 0) parts += "${s.runsLabel} ${live.completedRuns}"
        if (live.refills > 0) parts += "${s.refillsLabel} ${live.refills}"
        if (live.ceDrops > 0) parts += "${s.ceDropsLabel} ${live.ceDrops}"
        if (live.stopAfterRun) {
            parts += if (live.stopAfterRunState == StopAfterRunState.REQUESTED) {
                s.stopAfterRunPending
            } else {
                s.stopAfterRunArmed
            }
        }
        if (parts.isNotEmpty()) return parts.joinToString(" · ")
        val phase = live.activePhase.trim()
        if (phase.isNotEmpty() && phase.lowercase(Locale.ROOT) !in HIDDEN_PHASES) {
            return s.phaseDisplayName(phase)
        }
        return null
    }
}

/**
 * Pure JVM-testable event-driven polling policy for external (non-FGA) Maa pipeline tasks in [RunControls] (C6).
 *
 * Eliminates the unconditional 500 ms JNI+JSON poll loop:
 * - Zero polling when overlay is hidden, destroyed, detecting, or an FGAA battle is actively running
 *   (FGAA runs push every state transition directly via [RunControlsCoordinator.refresh]).
 * - Event-driven one-shot refresh (debounced) when overlay becomes visible & idle.
 * - Lightweight slow guard ONLY while the overlay is visibly shown and no FGA battle is running.
 */
internal class OverlayPipelinePollPolicy(
    private val activePipelineGuardMs: Long = ACTIVE_PIPELINE_GUARD_MS,
    private val visibleIdleGuardMs: Long = VISIBLE_IDLE_GUARD_MS,
    private val minEventGapMs: Long = MIN_EVENT_POLL_GAP_MS,
) {
    data class Decision(
        val pollNow: Boolean,
        val nextGuardDelayMs: Long?,
        val clearStalePipeline: Boolean,
    )

    private var wasVisibleIdle = false
    private var lastQueryAtMs = Long.MIN_VALUE

    fun evaluate(
        nowMs: Long,
        destroyed: Boolean,
        hostAlive: Boolean,
        overlayVisible: Boolean,
        bridgeRunning: Boolean,
        detecting: Boolean,
        hasPipelineTask: Boolean,
        forceImmediate: Boolean = false,
    ): Decision {
        if (destroyed || !hostAlive || !overlayVisible || bridgeRunning || detecting) {
            wasVisibleIdle = false
            return Decision(
                pollNow = false,
                nextGuardDelayMs = null,
                clearStalePipeline = bridgeRunning,
            )
        }
        val becameVisibleIdle = !wasVisibleIdle
        wasVisibleIdle = true
        val elapsedSinceLast = if (lastQueryAtMs == Long.MIN_VALUE) Long.MAX_VALUE else (nowMs - lastQueryAtMs)
        val shouldPollNow = (forceImmediate || becameVisibleIdle) && elapsedSinceLast >= minEventGapMs
        if (shouldPollNow) {
            lastQueryAtMs = nowMs
        }
        val nextGuard = if (hasPipelineTask) activePipelineGuardMs else visibleIdleGuardMs
        return Decision(
            pollNow = shouldPollNow,
            nextGuardDelayMs = nextGuard,
            clearStalePipeline = false,
        )
    }

    fun recordGuardFired(nowMs: Long) {
        lastQueryAtMs = nowMs
    }

    companion object {
        const val ACTIVE_PIPELINE_GUARD_MS = 2_000L
        const val VISIBLE_IDLE_GUARD_MS = 5_000L
        const val MIN_EVENT_POLL_GAP_MS = 400L
    }
}

/**
 * MXU-styled floating run controls hosted on either [AccessibilityOverlayHost] or [ServiceOverlayHost].
 *
 * - Minimal pill footprint during idle/running states so FGO recognition areas stay unobstructed.
 * - Expanded paused capsule with a **dedicated drag grip** separate from the Resume button so
 *   dragging never accidentally triggers Resume (Astra P2 #20).
 * - Persists resting coordinates separately per screen orientation (landscape vs portrait).
 * - Propagates foreground visibility, server changes, and live theme updates cleanly to [OverlayLauncher].
 */
internal class RunControls(
    private val host: OverlayHost,
    hostGeneration: Long = 0L,
) {
    private val context = host.context
    private var destroyed = false
    private val launcher = OverlayLauncher(host, hostGeneration) { refresh() }
    private val windows = context.getSystemService(WindowManager::class.java)
    private val preferences = context.getSharedPreferences("run-controls", 0)
    @Volatile private var panel: View? = null
    private var attachedPill: GameWindowPill? = null
    private var failedWindowId: Int? = null
    @Volatile private var panelBounds: OverlayBounds? = null
    private var pillContentView: View? = null

    private data class PausedActionTile(
        val root: LinearLayout,
        val icon: ImageView,
        val label: TextView,
    )

    private var pauseControlView: View? = null
    private var pauseIconView: ImageView? = null
    private var runningCounterView: TextView? = null
    private var runningArmedDotView: View? = null
    private var pausedStopAfterTile: PausedActionTile? = null
    private var pausedStatusView: TextView? = null
    private var detectingPulseAnimator: ObjectAnimator? = null

    private var expanded = false
    private var showingRunning = false
    private var showingDetection = false
    private var showingPipeline = false
    private var showingBattleMode = false
    private var renderedAppearanceVersion = -1L
    private var renderedBurnInVersion = -1L
    private var renderedDark = false
    private var renderedDisplayWidth = 0
    private var renderedDisplayHeight = 0
    private var loadedOrientationSuffix: String? = null
    private var restingX = 0
    private var restingY = 0
    private var burnInDimmed = false
    private var burnInShiftStep = 0
    private var burnInTuckedSide = OverlayEdgeSide.NONE
    private var burnInTranslationX = 0f
    private var isTouchingOrDragging = false

    private data class PipelineTask(val instance: String, val taskId: Long)
    private var pipelineTask: PipelineTask? = null
    private val pipelinePollPolicy = OverlayPipelinePollPolicy()
    private var pipelineQueryInFlight = false
    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
    @Volatile private var inputHidden = false
    @Volatile private var barrierHidden = false
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    val isShowing: Boolean get() = panel != null
    val isTemporarilyHidden: Boolean get() = inputHidden || barrierHidden
    val isDetecting: Boolean get() = launcher.isDetecting
    val isWorkbenchShowing: Boolean get() = launcher.isShowing
    fun currentScreenBounds(): OverlayBounds? = panelBounds
    fun displayDensity(): Float = context.resources.displayMetrics.density

    private val pipelinePollGuard = Runnable {
        if (destroyed) return@Runnable
        pipelinePollPolicy.recordGuardFired(android.os.SystemClock.elapsedRealtime())
        queryPipelineTaskAsync(rescheduleGuard = true)
    }

    private val burnInDimRunnable = Runnable {
        if (destroyed || panel == null || isTouchingOrDragging) return@Runnable
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled || !OverlayBurnInPolicy.supportsBurnInMitigation(currentPillMode())) return@Runnable
        burnInDimmed = true
        applyBurnInLayout(animate = true)
        scheduleNextBurnInShift()
    }

    private val burnInShiftRunnable = Runnable {
        if (destroyed || panel == null || !burnInDimmed || isTouchingOrDragging) return@Runnable
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled || !OverlayBurnInPolicy.supportsBurnInMitigation(currentPillMode())) return@Runnable
        burnInShiftStep += 1
        applyBurnInLayout(animate = false)
        scheduleNextBurnInShift()
    }

    private fun currentPillMode(): OverlayBurnInPillMode = when {
        showingDetection -> OverlayBurnInPillMode.DETECTING
        showingPipeline -> OverlayBurnInPillMode.PIPELINE_STOP
        expanded -> OverlayBurnInPillMode.PAUSED
        showingRunning -> OverlayBurnInPillMode.RUNNING
        else -> OverlayBurnInPillMode.IDLE
    }

    private fun cancelBurnInTimers() {
        main.removeCallbacks(burnInDimRunnable)
        main.removeCallbacks(burnInShiftRunnable)
    }

    private fun scheduleBurnInDimIfEligible() {
        cancelBurnInTimers()
        if (destroyed || panel == null || isTouchingOrDragging) return
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled || !OverlayBurnInPolicy.supportsBurnInMitigation(currentPillMode())) return
        if (burnInDimmed) {
            scheduleNextBurnInShift()
        } else {
            main.postDelayed(burnInDimRunnable, OverlayBurnInPolicy.IDLE_DIM_DELAY_MS)
        }
    }

    private fun scheduleNextBurnInShift() {
        main.removeCallbacks(burnInShiftRunnable)
        if (destroyed || panel == null || !burnInDimmed || isTouchingOrDragging) return
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled || !OverlayBurnInPolicy.supportsBurnInMitigation(currentPillMode())) return
        main.postDelayed(burnInShiftRunnable, OverlayBurnInPolicy.PIXEL_SHIFT_INTERVAL_MS)
    }

    private fun wakeFromBurnIn(animate: Boolean) {
        cancelBurnInTimers()
        val wasMitigated = burnInDimmed || burnInTuckedSide != OverlayEdgeSide.NONE || burnInTranslationX != 0f
        burnInDimmed = false
        burnInTuckedSide = OverlayEdgeSide.NONE
        burnInTranslationX = 0f
        val root = panel ?: return
        val content = pillContentView ?: root
        if (root is FrameLayout && content !== root) {
            root.clipChildren = false
            root.clipToPadding = false
        }
        val mode = currentPillMode()
        val targetAlpha = when {
            NativeFgaBridge.isPausePending() -> OverlayBurnInPolicy.ALPHA_PAUSE_PENDING
            mode == OverlayBurnInPillMode.RUNNING -> OverlayBurnInPolicy.ALPHA_RUNNING_ACTIVE
            else -> OverlayBurnInPolicy.ALPHA_ACTIVE
        }
        content.animate().cancel()
        if (animate && wasMitigated) {
            content.animate()
                .alpha(targetAlpha)
                .translationX(0f)
                .setDuration(OverlayBurnInPolicy.ALPHA_ANIM_WAKE_MS)
                .start()
        } else {
            content.alpha = targetAlpha
            content.translationX = 0f
        }
        updateBoundsSnapshot(root)
    }

    private fun applyBurnInLayout(animate: Boolean) {
        val root = panel ?: return
        val content = pillContentView ?: root
        val size = host.dimensions()
        ensureRestingPositionLoaded(size.widthPixels, size.heightPixels)
        val settings = OverlayBurnInPrefs.current(context)
        renderedBurnInVersion = OverlayBurnInPrefs.version()
        val mode = currentPillMode()
        val w = if (root.width > 0) root.width else root.measuredWidth
        val h = if (root.height > 0) root.height else root.measuredHeight
        val layout = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = mode,
            dimmed = burnInDimmed && !isTouchingOrDragging,
            pausePending = NativeFgaBridge.isPausePending(),
            shiftStep = burnInShiftStep,
            restingX = restingX,
            restingY = restingY,
            viewWidth = w,
            viewHeight = h,
            screenWidth = size.widthPixels,
            screenHeight = size.heightPixels,
            density = displayDensity(),
        )
        burnInTuckedSide = layout.tuckedSide
        burnInTranslationX = layout.contentTranslationX
        renderedDisplayWidth = size.widthPixels
        renderedDisplayHeight = size.heightPixels

        if (root is FrameLayout && content !== root) {
            val clipped = layout.tuckedSide != OverlayEdgeSide.NONE
            root.clipChildren = clipped
            root.clipToPadding = clipped
        }

        val posChanged = params.x != layout.windowX || params.y != layout.windowY
        params.x = layout.windowX
        params.y = layout.windowY
        if (posChanged) {
            safeUpdateViewLayout(root)
        }

        content.animate().cancel()
        if (animate) {
            val duration = if (layout.dimmed) OverlayBurnInPolicy.ALPHA_ANIM_DIM_MS else OverlayBurnInPolicy.ALPHA_ANIM_WAKE_MS
            content.animate()
                .alpha(layout.alpha)
                .translationX(layout.contentTranslationX)
                .setDuration(duration)
                .start()
        } else {
            content.alpha = layout.alpha
            content.translationX = layout.contentTranslationX
        }
        updateBoundsSnapshot(root)
    }

    private fun cancelPipelinePollGuard() {
        main.removeCallbacks(pipelinePollGuard)
    }

    private fun queryPipelineTaskAsync(rescheduleGuard: Boolean = false) {
        if (destroyed || pipelineQueryInFlight) return
        pipelineQueryInFlight = true
        worker.execute {
            val result = runCatching { NativeFgaBridge.overlayTask()?.let { org.json.JSONObject(it) } }.getOrNull()
            main.post {
                pipelineQueryInFlight = false
                if (destroyed) return@post
                if (result != null) {
                    val rawNext = if (result.has("taskId")) {
                        PipelineTask(result.getString("instanceId"), result.getLong("taskId"))
                    } else {
                        null
                    }
                    val next = rawNext?.takeUnless {
                        NativeFgaBridge.isRecentDetectionTaskId(it.taskId) || launcher.isDetectionTaskId(it.taskId)
                    }
                    if (pipelineTask != next) {
                        pipelineTask = next
                        refresh()
                        return@post
                    }
                }
                if (rescheduleGuard) {
                    reconcilePipelinePolling(forceImmediate = false)
                }
            }
        }
    }

    private fun reconcilePipelinePolling(forceImmediate: Boolean) {
        val bridgeRunning = NativeFgaBridge.isExecutableTaskRunning()
        val detecting = launcher.isDetecting
        val overlayVisible = !destroyed &&
            host.isAlive() &&
            !NativeFgaBridge.isOverlayHidden() &&
            RunControlsCoordinator.shouldShowForForeground() &&
            !inputHidden &&
            !barrierHidden
        val decision = pipelinePollPolicy.evaluate(
            nowMs = android.os.SystemClock.elapsedRealtime(),
            destroyed = destroyed,
            hostAlive = host.isAlive(),
            overlayVisible = overlayVisible,
            bridgeRunning = bridgeRunning,
            detecting = detecting,
            hasPipelineTask = pipelineTask != null,
            forceImmediate = forceImmediate,
        )
        if (decision.clearStalePipeline && pipelineTask != null) {
            pipelineTask = null
        }
        cancelPipelinePollGuard()
        if (decision.pollNow) {
            queryPipelineTaskAsync(rescheduleGuard = false)
        }
        decision.nextGuardDelayMs?.let { delayMs ->
            main.postDelayed(pipelinePollGuard, delayMs)
        }
    }

    /** Called by [RunControlsCoordinator] on the main thread when foreground/visibility changes (Astra P1 #4). */
    fun onVisibilityOrForegroundChanged(visible: Boolean, inferredServer: String?) {
        if (destroyed) return
        launcher.onVisibilityOrForegroundChanged(visible = visible, inferredServer = inferredServer)
    }

    /** Called by [RunControlsCoordinator] on the main thread for Shizuku anti-self-tap hiding/restoring. */
    fun setBarrierHidden(hidden: Boolean) {
        barrierHidden = hidden
        if (hidden) hide(preserveBurnInState = true) else refresh()
    }

    /** Called by [RunControlsCoordinator] on the main thread for Accessibility gesture barrier hiding/restoring. */
    fun setInputHidden(hidden: Boolean) {
        inputHidden = hidden
        if (hidden) hide(preserveBurnInState = true) else refresh()
    }

    private val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        host.windowType,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
        PixelFormat.TRANSLUCENT,
    ).apply { gravity = Gravity.TOP or Gravity.LEFT }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).roundToInt()

    private fun attachmentTarget(): Int? {
        if (android.os.Build.VERSION.SDK_INT < 34 || LocalShizukuCapture.active()) return null
        val service = context as? LocalInputService ?: return null
        return service.gameWindowId?.takeUnless { it == failedWindowId }
    }

    private fun fallbackToWindowManager(mount: GameWindowPill, error: Throwable? = null) {
        if (destroyed || attachedPill !== mount) return
        android.util.Log.w("FGAA", "Game window attachment unavailable, using accessibility overlay", error)
        failedWindowId = mount.windowId
        isTouchingOrDragging = false
        hide(preserveBurnInState = true)
        // Build a fresh view after the old ViewRoot releases its input channel.
        main.post { if (!destroyed && panel == null) refresh() }
    }

    private val verifyAttachment = object : Runnable {
        override fun run() {
            val mount = attachedPill ?: return
            val view = panel ?: return
            if (isTouchingOrDragging) {
                main.postDelayed(this, 200L)
            } else if (!runCatching { mount.verified(view, params.x, params.y) }.getOrDefault(false)) {
                fallbackToWindowManager(mount)
            }
        }
    }

    private fun updateBoundsSnapshot(view: View?) {
        if (view == null) {
            panelBounds = null
            return
        }
        val loc = IntArray(2)
        view.getLocationOnScreen(loc)
        val w = if (view.width > 0) view.width else view.measuredWidth
        val h = if (view.height > 0) view.height else view.measuredHeight
        // Windowless roots report surface-local coordinates. The transaction owns the offset.
        val useLocation = attachedPill == null && w > 0 && h > 0
        val left = if (useLocation) loc[0] else params.x
        val top = if (useLocation) loc[1] else params.y
        panelBounds = OverlayBurnInPolicy.computeVisibleBounds(
            windowLeft = left,
            windowTop = top,
            width = w,
            height = h,
            contentTranslationX = burnInTranslationX,
            screenWidth = renderedDisplayWidth,
            screenHeight = renderedDisplayHeight,
        )
    }

    private fun safeUpdateViewLayout(view: View) {
        if (destroyed || panel !== view || !view.isAttachedToWindow) return
        attachedPill?.let { mount ->
            runCatching { mount.update(view, params.x, params.y) }
                .onFailure { error -> main.post { fallbackToWindowManager(mount, error) } }
            return
        }
        runCatching { windows.updateViewLayout(view, params) }
            .onFailure { android.util.Log.w("FGAA", "Unable to update run controls layout", it) }
    }

    // Always called on the main thread, reading current execution state and active appearance.
    fun refresh() {
        if (destroyed || !host.isAlive()) {
            reconcilePipelinePolling(forceImmediate = false)
            hide()
            return
        }
        val detecting = launcher.isDetecting
        val bridgeRunning = NativeFgaBridge.isExecutableTaskRunning()
        val bridgePaused = bridgeRunning && !detecting && NativeFgaBridge.isPaused()
        if (!detecting) {
            launcher.onTaskExecutionChanged(running = bridgeRunning, paused = bridgePaused)
        }

        val activePipelineTask = pipelineTask?.takeUnless {
            NativeFgaBridge.isRecentDetectionTaskId(it.taskId) || launcher.isDetectionTaskId(it.taskId)
        }
        val pipelineOnly = !detecting && !bridgeRunning && !launcher.isShowing && activePipelineTask != null
        val running = detecting || bridgeRunning
        val bridgeOverlayHidden = NativeFgaBridge.isOverlayHidden()
        val foregroundVisible = RunControlsCoordinator.shouldShowForForeground()
        if (bridgeOverlayHidden || !foregroundVisible) {
            reconcilePipelinePolling(forceImmediate = false)
            launcher.onVisibilityOrForegroundChanged(
                visible = false,
                inferredServer = RunControlsCoordinator.inferredForegroundServer(),
            )
            hide()
            return
        }
        if (inputHidden || barrierHidden) {
            reconcilePipelinePolling(forceImmediate = false)
            hide(preserveBurnInState = true)
            return
        }
        reconcilePipelinePolling(forceImmediate = false)

        val appearance = OverlayAppearance.current(context)
        val burnInVersion = OverlayBurnInPrefs.version()
        val live = NativeFgaBridge.overlayLiveStatus()
        val paused = bridgePaused
        val themeChanged = renderedAppearanceVersion != appearance.version || renderedDark != appearance.dark
        val burnInChanged = renderedBurnInVersion != burnInVersion
        if (themeChanged) {
            launcher.onAppearanceChanged(appearance)
        }
        val layoutChanged = expanded != paused ||
            showingRunning != running ||
            showingDetection != detecting ||
            showingPipeline != pipelineOnly ||
            (paused && showingBattleMode != live.isBattleMode)

        val targetId = attachmentTarget()
        if (panel != null && (layoutChanged || themeChanged || attachedPill?.windowId != targetId)) {
            hide(preserveBurnInState = false)
        }
        if (panel != null) {
            updateDynamicIndicators(appearance, live, paused)
            panel?.let { v ->
                val size = host.dimensions()
                if (size.widthPixels != renderedDisplayWidth || size.heightPixels != renderedDisplayHeight || burnInChanged) {
                    ensureRestingPositionLoaded(size.widthPixels, size.heightPixels)
                    v.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
                    applyBurnInLayout(animate = burnInChanged)
                    if (burnInChanged) {
                        scheduleBurnInDimIfEligible()
                    }
                }
            }
            return
        }

        expanded = paused
        showingRunning = running
        showingDetection = detecting
        showingPipeline = pipelineOnly
        showingBattleMode = live.isBattleMode
        renderedAppearanceVersion = appearance.version
        renderedBurnInVersion = burnInVersion
        renderedDark = appearance.dark

        val rootView = when {
            detecting -> buildDetectingPill(appearance)
            pipelineOnly -> buildPipelineStopPill(appearance)
            paused -> buildPausedCapsule(appearance, live)
            running -> buildRunningPill(appearance, live)
            else -> buildIdlePill(appearance)
        }
        if (pillContentView == null) {
            pillContentView = rootView
        }

        rootView.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            if (panel === v) updateBoundsSnapshot(v)
        }
        rootView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) = Unit
            override fun onViewDetachedFromWindow(v: View) {
                if (panel === v) {
                    val lost = attachedPill
                    if (lost != null) {
                        main.post { fallbackToWindowManager(lost) }
                        return
                    }
                    cancelBurnInTimers()
                    panel = null
                    pillContentView = null
                    panelBounds = null
                    clearDynamicRefs()
                }
            }
        })
        val size = host.dimensions()
        ensureRestingPositionLoaded(size.widthPixels, size.heightPixels)
        rootView.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        val initialLayout = OverlayBurnInPolicy.computePillLayout(
            settings = OverlayBurnInPrefs.current(context),
            mode = currentPillMode(),
            dimmed = burnInDimmed,
            pausePending = NativeFgaBridge.isPausePending(),
            shiftStep = burnInShiftStep,
            restingX = restingX,
            restingY = restingY,
            viewWidth = rootView.measuredWidth,
            viewHeight = rootView.measuredHeight,
            screenWidth = size.widthPixels,
            screenHeight = size.heightPixels,
            density = displayDensity(),
        )
        burnInDimmed = initialLayout.dimmed
        burnInTuckedSide = initialLayout.tuckedSide
        burnInTranslationX = initialLayout.contentTranslationX
        renderedDisplayWidth = size.widthPixels
        renderedDisplayHeight = size.heightPixels
        params.x = initialLayout.windowX
        params.y = initialLayout.windowY
        val content = pillContentView ?: rootView
        if (rootView is FrameLayout && content !== rootView) {
            val clipped = initialLayout.tuckedSide != OverlayEdgeSide.NONE
            rootView.clipChildren = clipped
            rootView.clipToPadding = clipped
        }
        content.alpha = initialLayout.alpha
        content.translationX = initialLayout.contentTranslationX
        try {
            if (targetId != null && android.os.Build.VERSION.SDK_INT >= 34) {
                val mount = GameWindowPill(context as LocalInputService, targetId)
                attachedPill = mount
                mount.attach(rootView, params.x, params.y)
                main.postDelayed(verifyAttachment, 450L)
            } else {
                windows.addView(rootView, params)
            }
            panel = rootView
            updateDynamicIndicators(appearance, live, paused)
            updateBoundsSnapshot(rootView)
            scheduleBurnInDimIfEligible()
        } catch (error: Exception) {
            attachedPill?.let {
                fallbackToWindowManager(it, error)
                return
            }
            cancelBurnInTimers()
            panel = null
            pillContentView = null
            panelBounds = null
            clearDynamicRefs()
            android.util.Log.w("FGAA", "Unable to show run controls", error)
        }
    }

    /** Wraps a resting-eligible pill in a clip-capable host frame so edge tuck retains a full >= 44dp touch target. */
    private fun wrapTuckablePill(pill: View): View {
        val wrapper = FrameLayout(context).apply {
            clipChildren = false
            clipToPadding = false
            contentDescription = pill.contentDescription
            addView(
                pill,
                FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.WRAP_CONTENT,
                    FrameLayout.LayoutParams.WRAP_CONTENT,
                ),
            )
            setOnClickListener {
                if (pill.isEnabled) pill.performClick()
            }
        }
        pillContentView = pill
        attachDragHandler(grip = wrapper, root = wrapper, triggerClickOnTap = true)
        return wrapper
    }

    private fun buildIdlePill(appearance: OverlayAppearanceSnapshot): View {
        val c = appearance.colors
        val s = appearance.strings
        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumWidth = dp(44)
            minimumHeight = dp(44)
            setPadding(dp(11), dp(10), dp(11), dp(10))
            elevation = dp(6).toFloat()
            contentDescription = s.start
            background = GradientDrawable().apply {
                setColor(OverlayColorMath.withAlpha(c.bgSecondary, 240))
                setStroke(dp(1).coerceAtLeast(1), OverlayColorMath.withAlpha(c.accent, 175))
                cornerRadius = dp(22).toFloat()
            }
            addView(
                ImageView(context).apply {
                    setImageResource(R.drawable.fgaa_play)
                    imageTintList = ColorStateList.valueOf(c.accentText)
                    layoutParams = LinearLayout.LayoutParams(dp(20), dp(20))
                },
            )
            setOnClickListener {
                // Defer opening until the pill's ACTION_UP touch sequence settles cleanly so
                // Android 14-16 / HyperOS InputDispatcher cannot deliver a stray touch to the new dialog.
                main.post { if (!destroyed) launcher.show() }
            }
        }
        return wrapTuckablePill(pill)
    }

    private fun buildDetectingPill(appearance: OverlayAppearanceSnapshot): View {
        val c = appearance.colors
        val s = appearance.strings
        val sparklesIcon = ImageView(context).apply {
            setImageResource(R.drawable.fgaa_sparkles)
            imageTintList = ColorStateList.valueOf(c.accentText)
            layoutParams = LinearLayout.LayoutParams(dp(18), dp(18))
        }
        detectingPulseAnimator?.cancel()
        detectingPulseAnimator = ObjectAnimator.ofFloat(sparklesIcon, View.ALPHA, 1f, 0.35f).apply {
            duration = 520L
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            start()
        }
        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumWidth = dp(44)
            minimumHeight = dp(44)
            setPadding(dp(11), dp(10), dp(11), dp(10))
            elevation = dp(6).toFloat()
            contentDescription = s.detecting
            background = GradientDrawable().apply {
                setColor(OverlayColorMath.withAlpha(c.bgSecondary, 242))
                setStroke(dp(1).coerceAtLeast(1), c.accent)
                cornerRadius = dp(22).toFloat()
            }
            addView(sparklesIcon)
            setOnClickListener {
                main.post { if (!destroyed) launcher.cancelDetectionAndOpen() }
            }
        }
        attachDragHandler(grip = pill, root = pill, triggerClickOnTap = true)
        return pill
    }

    private fun buildPipelineStopPill(appearance: OverlayAppearanceSnapshot): View {
        val c = appearance.colors
        val s = appearance.strings
        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumWidth = dp(44)
            minimumHeight = dp(44)
            setPadding(dp(11), dp(10), dp(11), dp(10))
            elevation = dp(6).toFloat()
            contentDescription = s.stop
            background = GradientDrawable().apply {
                setColor(OverlayColorMath.withAlpha(c.bgSecondary, 240))
                setStroke(dp(1).coerceAtLeast(1), OverlayColorMath.withAlpha(c.error, 195))
                cornerRadius = dp(22).toFloat()
            }
            addView(
                ImageView(context).apply {
                    setImageResource(R.drawable.fgaa_stop)
                    imageTintList = ColorStateList.valueOf(c.error)
                    layoutParams = LinearLayout.LayoutParams(dp(18), dp(18))
                },
            )
            setOnClickListener {
                pipelineTask?.let { task ->
                    worker.execute {
                        NativeFgaBridge.stopOverlayTask(task.instance, task.taskId)
                        main.postDelayed({ if (!destroyed) reconcilePipelinePolling(forceImmediate = true) }, 250L)
                    }
                }
            }
        }
        return wrapTuckablePill(pill)
    }

    /** Ultra-compact running pill (pause icon + tiny run count / armed stop-after-run dot). */
    private fun buildRunningPill(
        appearance: OverlayAppearanceSnapshot,
        live: OverlayLiveStatus,
    ): View {
        val c = appearance.colors
        val s = appearance.strings
        val icon = ImageView(context).apply {
            setImageResource(R.drawable.fgaa_pause)
            imageTintList = ColorStateList.valueOf(c.textPrimary)
            layoutParams = LinearLayout.LayoutParams(dp(17), dp(17))
        }
        val counter = TextView(context).apply {
            setTextColor(c.textSecondary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            typeface = Typeface.MONOSPACE
            setTypeface(typeface, Typeface.BOLD)
            setPadding(dp(5), dp(1), dp(5), dp(1))
            background = GradientDrawable().apply {
                setColor(c.bgTertiary)
                cornerRadius = dp(8).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(5)
            }
            visibility = View.GONE
        }
        val armedDot = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(7), dp(7)).apply {
                marginStart = dp(5)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(c.warning)
            }
            visibility = View.GONE
        }
        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumWidth = dp(42)
            minimumHeight = dp(42)
            setPadding(dp(10), dp(9), dp(10), dp(9))
            elevation = dp(5).toFloat()
            contentDescription = s.pause
            background = runningPillBackground(c, live.stopAfterRun)
            addView(icon)
            addView(counter)
            addView(armedDot)
            setOnClickListener { NativeFgaBridge.togglePause() }
        }
        pauseControlView = pill
        pauseIconView = icon
        runningCounterView = counter
        runningArmedDotView = armedDot
        return wrapTuckablePill(pill)
    }

    private fun runningPillBackground(c: OverlayColors, armed: Boolean): GradientDrawable =
        GradientDrawable().apply {
            setColor(OverlayColorMath.withAlpha(c.bgSecondary, 232))
            setStroke(
                dp(1).coerceAtLeast(1),
                if (armed) OverlayColorMath.withAlpha(c.warning, 220) else c.border,
            )
            cornerRadius = dp(21).toFloat()
        }

    /**
     * Expanded capsule while paused: dedicated drag grip + Resume + optional Stop-after-run +
     * Stop now + Open FGAA + slim status strip.
     *
     * CRITICAL (Astra P2 #20): Dragging is bound strictly to the dedicated drag grip and
     * non-button capsule surface — NEVER to the Resume button — so moving the capsule out of
     * the way during manual card/support selection can NEVER accidentally trigger Resume!
     */
    private fun buildPausedCapsule(
        appearance: OverlayAppearanceSnapshot,
        live: OverlayLiveStatus,
    ): View {
        val c = appearance.colors
        val s = appearance.strings

        val capsule = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(6), dp(6), dp(6), dp(6))
            elevation = dp(8).toFloat()
            background = GradientDrawable().apply {
                setColor(OverlayColorMath.withAlpha(c.bgSecondary, 246))
                setStroke(dp(1).coerceAtLeast(1), c.border)
                cornerRadius = dp(18).toFloat()
            }
        }

        val actionRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        // Dedicated leading drag grip (non-clickable drag-only area, >= 46dp height to align with labeled tiles).
        val dragGrip = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(dp(24), dp(46)).apply {
                marginEnd = dp(4)
            }
            contentDescription = s.dragControls
            background = OverlayDialogKit.roundedBg(context, c.bgTertiary, 10f, c.border, 1f)
            repeat(3) { idx ->
                addView(
                    View(context).apply {
                        layoutParams = LinearLayout.LayoutParams(dp(4), dp(4)).apply {
                            if (idx > 0) topMargin = dp(3)
                        }
                        background = GradientDrawable().apply {
                            shape = GradientDrawable.OVAL
                            setColor(c.textMuted)
                        }
                    },
                )
            }
        }
        actionRow.addView(dragGrip)

        // O-P1-4: Compact vertical icon + 2-char micro-label action tiles (>= 46dp touch target)
        // so players never confuse "Stop after run" with "Stop now".
        fun capsuleActionTile(
            iconRes: Int,
            microLabel: String,
            description: String,
            fillColor: Int,
            foregroundTint: Int,
            strokeColor: Int? = null,
            onClick: () -> Unit,
        ): PausedActionTile {
            val iconView = ImageView(context).apply {
                setImageResource(iconRes)
                scaleType = ImageView.ScaleType.CENTER_INSIDE
                imageTintList = ColorStateList.valueOf(foregroundTint)
                layoutParams = LinearLayout.LayoutParams(dp(18), dp(18))
            }
            val labelView = TextView(context).apply {
                text = microLabel
                setTextColor(foregroundTint)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f)
                setTypeface(typeface, Typeface.BOLD)
                includeFontPadding = false
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply {
                    topMargin = dp(2)
                }
            }
            val tile = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                minimumWidth = dp(46)
                minimumHeight = dp(46)
                setPadding(dp(6), dp(6), dp(6), dp(5))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                )
                isClickable = true
                isFocusable = true
                contentDescription = description
                background = OverlayDialogKit.roundedBg(context, fillColor, 12f, strokeColor, 1f)
                addView(iconView)
                addView(labelView)
                setOnClickListener { if (isEnabled) onClick() }
            }
            return PausedActionTile(root = tile, icon = iconView, label = labelView)
        }

        // 1. Primary Resume button (click-only — NEVER drags!)
        val resumeTile = capsuleActionTile(
            iconRes = R.drawable.fgaa_play,
            microLabel = s.capsuleResume,
            description = s.resume,
            fillColor = c.accent,
            foregroundTint = c.onAccent,
        ) { NativeFgaBridge.togglePause() }
        actionRow.addView(resumeTile.root)
        pauseControlView = resumeTile.root
        pauseIconView = resumeTile.icon

        // 2. Stop-after-run toggle (Battle mode only)
        if (live.isBattleMode) {
            val stopAfterTile = capsuleActionTile(
                iconRes = R.drawable.fgaa_stop_after,
                microLabel = s.capsuleStopAfterRun,
                description = if (live.stopAfterRun) s.cancelStopAfterRun else s.stopAfterRun,
                fillColor = if (live.stopAfterRun) c.warningSoft else c.bgTertiary,
                foregroundTint = if (live.stopAfterRun) c.warning else c.textSecondary,
                strokeColor = if (live.stopAfterRun) c.warning else c.border,
            ) { NativeFgaBridge.toggleStopAfterRun() }.apply {
                (root.layoutParams as LinearLayout.LayoutParams).marginStart = dp(6)
            }
            pausedStopAfterTile = stopAfterTile
            actionRow.addView(stopAfterTile.root)
        }

        // 3. Stop now button (error tinted)
        val stopNowTile = capsuleActionTile(
            iconRes = R.drawable.fgaa_stop,
            microLabel = s.capsuleStop,
            description = s.stop,
            fillColor = c.errorSoft,
            foregroundTint = c.error,
            strokeColor = OverlayColorMath.withAlpha(c.error, 115),
        ) { NativeFgaBridge.stopActiveTask() }.apply {
            (root.layoutParams as LinearLayout.LayoutParams).marginStart = dp(6)
        }
        actionRow.addView(stopNowTile.root)

        // 4. Open FGAA shortcut
        val openAppTile = capsuleActionTile(
            iconRes = R.drawable.fgaa_open_app,
            microLabel = s.capsuleOpenApp,
            description = s.openApp,
            fillColor = c.bgTertiary,
            foregroundTint = c.textSecondary,
            strokeColor = c.border,
        ) { OverlayDialogKit.openMainApp(context) }.apply {
            (root.layoutParams as LinearLayout.LayoutParams).marginStart = dp(6)
        }
        actionRow.addView(openAppTile.root)

        capsule.addView(actionRow)

        // Slim live counter / phase tag below action buttons when paused (also draggable!)
        val statusStrip = TextView(context).apply {
            setTextColor(c.textSecondary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            typeface = Typeface.MONOSPACE
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(6), dp(4), dp(6), dp(2))
            visibility = View.GONE
        }
        pausedStatusView = statusStrip
        capsule.addView(
            statusStrip,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ),
        )

        attachDragHandler(grip = dragGrip, root = capsule, triggerClickOnTap = false)
        attachDragHandler(grip = statusStrip, root = capsule, triggerClickOnTap = false)
        attachDragHandler(grip = capsule, root = capsule, triggerClickOnTap = false)
        return capsule
    }

    /**
     * Multi-touch and `ACTION_CANCEL` safe drag handler with attached-window guarded `updateViewLayout`.
     * When [triggerClickOnTap] is `false` (paused capsule grip/background), tapping NEVER invokes a click action.
     */
    private fun attachDragHandler(grip: View, root: View, triggerClickOnTap: Boolean) {
        var activePointerId = MotionEvent.INVALID_POINTER_ID
        var originX = 0
        var originY = 0
        var downRawX = 0f
        var downRawY = 0f
        var dragging = false
        var multiTouchAborted = false
        val slop = ViewConfiguration.get(context).scaledTouchSlop
        grip.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    activePointerId = event.getPointerId(0)
                    isTouchingOrDragging = true
                    wakeFromBurnIn(animate = true)
                    originX = params.x
                    originY = params.y
                    downRawX = event.rawX
                    downRawY = event.rawY
                    dragging = false
                    multiTouchAborted = false
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    multiTouchAborted = true
                    if (dragging) {
                        saveCurrentRestingPosition()
                        dragging = false
                    }
                    activePointerId = MotionEvent.INVALID_POINTER_ID
                }
                MotionEvent.ACTION_MOVE -> {
                    if (multiTouchAborted || activePointerId == MotionEvent.INVALID_POINTER_ID) return@setOnTouchListener true
                    val pointerIdx = event.findPointerIndex(activePointerId)
                    if (pointerIdx < 0) return@setOnTouchListener true
                    val dx = event.rawX - downRawX
                    val dy = event.rawY - downRawY
                    if (!dragging && dx * dx + dy * dy > slop * slop) dragging = true
                    if (dragging) {
                        val size = host.dimensions()
                        params.x = originX + dx.roundToInt()
                        params.y = originY + dy.roundToInt()
                        clamp(root, size.widthPixels, size.heightPixels)
                        safeUpdateViewLayout(root)
                        updateBoundsSnapshot(root)
                    }
                }
                MotionEvent.ACTION_UP -> {
                    val wasMultiTouch = multiTouchAborted
                    val wasDragging = dragging
                    activePointerId = MotionEvent.INVALID_POINTER_ID
                    dragging = false
                    multiTouchAborted = false
                    isTouchingOrDragging = false
                    if (wasDragging) {
                        burnInShiftStep = 0
                        saveCurrentRestingPosition()
                        updateBoundsSnapshot(root)
                        scheduleBurnInDimIfEligible()
                    } else if (!wasMultiTouch && triggerClickOnTap && grip.isEnabled) {
                        grip.performClick()
                        scheduleBurnInDimIfEligible()
                    } else {
                        scheduleBurnInDimIfEligible()
                    }
                }
                MotionEvent.ACTION_CANCEL -> {
                    if (dragging) {
                        burnInShiftStep = 0
                        saveCurrentRestingPosition()
                        updateBoundsSnapshot(root)
                    }
                    activePointerId = MotionEvent.INVALID_POINTER_ID
                    dragging = false
                    multiTouchAborted = false
                    isTouchingOrDragging = false
                    scheduleBurnInDimIfEligible()
                }
            }
            true
        }
    }

    private fun updateDynamicIndicators(
        appearance: OverlayAppearanceSnapshot,
        live: OverlayLiveStatus,
        paused: Boolean,
    ) {
        val c = appearance.colors
        val s = appearance.strings
        val pending = NativeFgaBridge.isPausePending()

        pauseControlView?.apply {
            isEnabled = !pending
            if (paused) {
                alpha = if (pending) OverlayBurnInPolicy.ALPHA_PAUSE_PENDING else OverlayBurnInPolicy.ALPHA_ACTIVE
            } else {
                val targetAlpha = when {
                    pending -> OverlayBurnInPolicy.ALPHA_PAUSE_PENDING
                    burnInDimmed && OverlayBurnInPrefs.current(context).enabled -> OverlayBurnInPolicy.ALPHA_RUNNING_DIMMED
                    else -> OverlayBurnInPolicy.ALPHA_RUNNING_ACTIVE
                }
                alpha = targetAlpha
            }
            contentDescription = when {
                pending -> s.pausePending
                paused -> s.resume
                else -> s.pause
            }
        }
        pauseIconView?.setImageResource(if (paused) R.drawable.fgaa_play else R.drawable.fgaa_pause)

        if (!paused) {
            var sizeChanged = false
            runningCounterView?.apply {
                val nextVis = if (live.completedRuns > 0) View.VISIBLE else View.GONE
                val nextText = if (live.completedRuns > 0) "×${live.completedRuns}" else ""
                if (visibility != nextVis || text.toString() != nextText) {
                    text = nextText
                    visibility = nextVis
                    sizeChanged = true
                }
            }
            runningArmedDotView?.apply {
                val nextVis = if (live.stopAfterRun) View.VISIBLE else View.GONE
                if (visibility != nextVis) {
                    visibility = nextVis
                    sizeChanged = true
                }
            }
            (pauseControlView as? LinearLayout)?.background = runningPillBackground(c, live.stopAfterRun)
            if (sizeChanged) {
                reclampPanelLayout()
            }
        } else {
            val stopAfterPending = live.stopAfterRun && live.stopAfterRunState == StopAfterRunState.REQUESTED
            pausedStopAfterTile?.apply {
                root.contentDescription = when {
                    stopAfterPending -> s.stopAfterRunPending
                    live.stopAfterRun -> s.cancelStopAfterRun
                    else -> s.stopAfterRun
                }
                root.alpha = if (stopAfterPending) 0.78f else 1f
                val fg = if (live.stopAfterRun) c.warning else c.textSecondary
                icon.imageTintList = ColorStateList.valueOf(fg)
                label.setTextColor(fg)
                root.background = OverlayDialogKit.roundedBg(
                    context = context,
                    fillColor = if (live.stopAfterRun) c.warningSoft else c.bgTertiary,
                    radiusDp = 12f,
                    strokeColor = if (live.stopAfterRun) c.warning else c.border,
                    strokeDp = 1f,
                )
            }
            var pausedSizeChanged = false
            pausedStatusView?.apply {
                val summary = formatPausedStatusSummary(s, live)
                val nextVis = if (summary != null) View.VISIBLE else View.GONE
                val nextText = summary.orEmpty()
                if (visibility != nextVis || text.toString() != nextText) {
                    text = nextText
                    visibility = nextVis
                    pausedSizeChanged = true
                }
                if (summary != null) {
                    setTextColor(if (live.stopAfterRun) c.warning else c.textSecondary)
                }
            }
            // Re-measure & re-clamp X/Y when paused status strip appears or resizes (Astra P2 #20).
            if (pausedSizeChanged) {
                reclampPanelLayout()
            }
        }
    }

    private fun reclampPanelLayout() {
        val v = panel ?: return
        v.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        if (burnInDimmed && !isTouchingOrDragging && OverlayBurnInPolicy.supportsBurnInMitigation(currentPillMode())) {
            applyBurnInLayout(animate = false)
            return
        }
        val size = host.dimensions()
        params.x = restingX
        params.y = restingY
        clamp(v, size.widthPixels, size.heightPixels)
        safeUpdateViewLayout(v)
        updateBoundsSnapshot(v)
    }

    private fun formatPausedStatusSummary(s: OverlayStrings, live: OverlayLiveStatus): String? =
        RunControlsStatusFormatter.formatPausedStatusSummary(s, live)

    private fun ensureRestingPositionLoaded(screenWidth: Int, screenHeight: Int) {
        val suffix = OverlayPositionPolicy.orientationSuffix(screenWidth, screenHeight)
        if (loadedOrientationSuffix == suffix) return
        val keyX = OverlayPositionPolicy.keyX(screenWidth, screenHeight)
        val keyY = OverlayPositionPolicy.keyY(screenWidth, screenHeight)
        val fallbackX = preferences.getInt("x", dp(10))
        val fallbackY = preferences.getInt("y", dp(72))
        restingX = preferences.getInt(keyX, fallbackX)
        restingY = preferences.getInt(keyY, fallbackY)
        loadedOrientationSuffix = suffix
    }

    private fun clamp(view: View, screenWidth: Int, screenHeight: Int) {
        renderedDisplayWidth = screenWidth
        renderedDisplayHeight = screenHeight
        params.x = OverlayPositionPolicy.clampX(params.x, view.measuredWidth, screenWidth)
        params.y = OverlayPositionPolicy.clampY(params.y, view.measuredHeight, screenHeight)
    }

    private fun saveCurrentRestingPosition() {
        val size = host.dimensions()
        val keyX = OverlayPositionPolicy.keyX(size.widthPixels, size.heightPixels)
        val keyY = OverlayPositionPolicy.keyY(size.widthPixels, size.heightPixels)
        restingX = params.x
        restingY = params.y
        loadedOrientationSuffix = OverlayPositionPolicy.orientationSuffix(size.widthPixels, size.heightPixels)
        preferences.edit()
            .putInt(keyX, restingX)
            .putInt(keyY, restingY)
            .apply()
    }

    private fun clearDynamicRefs() {
        detectingPulseAnimator?.cancel()
        detectingPulseAnimator = null
        pauseControlView = null
        pauseIconView = null
        runningCounterView = null
        runningArmedDotView = null
        pausedStopAfterTile = null
        pausedStatusView = null
    }

    private fun hide(preserveBurnInState: Boolean = false) {
        cancelBurnInTimers()
        pillContentView?.animate()?.cancel()
        main.removeCallbacks(verifyAttachment)
        val mount = attachedPill
        attachedPill = null
        if (mount != null) {
            panel = null
            mount.close()
        } else panel?.let { view ->
            // Do NOT overwrite restingX/Y here: visual clamping of an expanded paused capsule
            // near the right edge must leave the user's saved resting position untouched.
            runCatching { windows.removeViewImmediate(view) }
                .onFailure { android.util.Log.w("FGAA", "Unable to remove run controls", it) }
        }
        panel = null
        pillContentView = null
        panelBounds = null
        if (!preserveBurnInState) {
            burnInDimmed = false
            burnInShiftStep = 0
            burnInTuckedSide = OverlayEdgeSide.NONE
            burnInTranslationX = 0f
            isTouchingOrDragging = false
        }
        clearDynamicRefs()
    }

    fun destroy() {
        destroyed = true
        launcher.destroy()
        cancelPipelinePollGuard()
        worker.shutdown()
        hide()
    }
}
