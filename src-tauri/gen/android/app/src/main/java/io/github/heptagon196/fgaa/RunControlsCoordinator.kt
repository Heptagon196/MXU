package io.github.heptagon196.fgaa

import android.accessibilityservice.GestureDescription
import android.content.res.ColorStateList
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.roundToInt

/** Lightweight state for the floating "PC connected" indicator pill (P4-7 / T28). */
internal data class RemoteSessionBadgeState(
    val role: String,
    val peerName: String? = null,
    val sessionId: String? = null,
    val instanceId: String? = null,
)

/**
 * Compact non-intrusive floating pill displayed while an external/PC Agent session is connected,
 * with a one-tap local disconnect/revoke action (T28).
 */
internal class RemoteSessionBadgeOverlay(
    private val host: OverlayHost,
    private val onDisconnect: (RemoteSessionBadgeState) -> Unit,
) {
    private val context = host.context
    private val windows = context.getSystemService(WindowManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var pillView: View? = null
    @Volatile private var pillBounds: OverlayBounds? = null
    @Volatile private var barrierHidden: Boolean = false
    @Volatile private var inputHidden: Boolean = false
    private var currentState: RemoteSessionBadgeState? = null
    private var destroyed = false
    private var baseX = 0
    private var baseY = 0
    private var burnInDimmed = false
    private var burnInShiftStep = 0

    private val burnInDimRunnable = Runnable {
        if (destroyed || pillView == null) return@Runnable
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled) return@Runnable
        burnInDimmed = true
        applyBurnInLayout(animate = true)
        scheduleNextBurnInShift()
    }

    private val burnInShiftRunnable = Runnable {
        if (destroyed || pillView == null || !burnInDimmed) return@Runnable
        val settings = OverlayBurnInPrefs.current(context)
        if (!settings.enabled) return@Runnable
        burnInShiftStep += 1
        applyBurnInLayout(animate = false)
        scheduleNextBurnInShift()
    }

    private fun cancelBurnInTimers() {
        main.removeCallbacks(burnInDimRunnable)
        main.removeCallbacks(burnInShiftRunnable)
    }

    private fun scheduleNextBurnInShift() {
        main.removeCallbacks(burnInShiftRunnable)
        if (destroyed || pillView == null || !burnInDimmed) return
        if (!OverlayBurnInPrefs.current(context).enabled) return
        main.postDelayed(burnInShiftRunnable, OverlayBurnInPolicy.PIXEL_SHIFT_INTERVAL_MS)
    }

    private fun applyBurnInLayout(animate: Boolean) {
        val view = pillView ?: return
        val size = host.dimensions()
        val w = if (view.width > 0) view.width else view.measuredWidth
        val h = if (view.height > 0) view.height else view.measuredHeight
        val layout = OverlayBurnInPolicy.computeBadgeLayout(
            settings = OverlayBurnInPrefs.current(context),
            dimmed = burnInDimmed,
            shiftStep = burnInShiftStep,
            baseX = baseX,
            baseY = baseY,
            viewWidth = w,
            viewHeight = h,
            screenWidth = size.widthPixels,
            screenHeight = size.heightPixels,
            density = context.resources.displayMetrics.density,
        )
        val posChanged = params.x != layout.windowX || params.y != layout.windowY
        params.x = layout.windowX
        params.y = layout.windowY
        if (posChanged && view.isAttachedToWindow) {
            runCatching { windows.updateViewLayout(view, params) }
                .onFailure { android.util.Log.w("FGAA", "Unable to shift remote session badge", it) }
        }
        view.animate().cancel()
        if (animate) {
            view.animate().alpha(layout.alpha).setDuration(OverlayBurnInPolicy.ALPHA_ANIM_DIM_MS).start()
        } else {
            view.alpha = layout.alpha
        }
        updateBoundsSnapshot(view)
    }

    private val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        host.windowType,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
        PixelFormat.TRANSLUCENT,
    ).apply { gravity = Gravity.TOP or Gravity.LEFT }

    fun currentScreenBounds(): OverlayBounds? = pillBounds

    fun setBarrierHidden(hidden: Boolean) {
        barrierHidden = hidden
        if (hidden) hide() else refresh(currentState)
    }

    fun setInputHidden(hidden: Boolean) {
        inputHidden = hidden
        if (hidden) hide() else refresh(currentState)
    }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).roundToInt()

    private fun updateBoundsSnapshot(view: View?) {
        if (view == null) {
            pillBounds = null
            return
        }
        val loc = IntArray(2)
        view.getLocationOnScreen(loc)
        val w = if (view.width > 0) view.width else view.measuredWidth
        val h = if (view.height > 0) view.height else view.measuredHeight
        pillBounds = if (w > 0 && h > 0) {
            OverlayBounds(loc[0], loc[1], loc[0] + w, loc[1] + h)
        } else {
            OverlayBounds(params.x, params.y, params.x + w, params.y + h)
        }
    }

    fun refresh(state: RemoteSessionBadgeState?) {
        currentState = state
        if (destroyed || !host.isAlive() || state == null || barrierHidden || inputHidden ||
            NativeFgaBridge.isOverlayHidden() || !RunControlsCoordinator.shouldShowForForeground()
        ) {
            hide()
            return
        }

        // Recreate pill cleanly so role/label/theme changes update layout width and colors accurately.
        hide()
        val appearance = OverlayAppearance.current(context)
        val c = appearance.colors
        val s = appearance.strings
        val label = s.formatRemoteConnected(state.role)
        val disconnectDesc = s.remoteDisconnectDesc

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(10), dp(6), dp(8), dp(6))
            elevation = dp(4).toFloat()
            contentDescription = "$label — $disconnectDesc"
            background = GradientDrawable().apply {
                setColor(OverlayColorMath.withAlpha(c.bgSecondary, 240))
                setStroke(dp(1).coerceAtLeast(1), OverlayColorMath.withAlpha(c.accent, 210))
                cornerRadius = dp(18).toFloat()
            }
            setOnClickListener { onDisconnect(state) }
        }

        val dot = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(7), dp(7)).apply {
                marginEnd = dp(6)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(c.success)
            }
        }
        val textView = TextView(context).apply {
            text = label
            setTextColor(c.textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTypeface(typeface, Typeface.BOLD)
            maxLines = 1
        }
        val closeIcon = ImageView(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(16), dp(16)).apply {
                marginStart = dp(6)
            }
            setImageResource(R.drawable.fgaa_close)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(2), dp(2), dp(2), dp(2))
            imageTintList = ColorStateList.valueOf(c.error)
            contentDescription = disconnectDesc
        }

        container.addView(dot)
        container.addView(textView)
        container.addView(closeIcon)
        container.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            if (pillView === v) updateBoundsSnapshot(v)
        }

        container.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        val size = host.dimensions()
        baseX = (size.widthPixels - container.measuredWidth - dp(12)).coerceAtLeast(0)
        baseY = dp(12).coerceIn(0, (size.heightPixels - container.measuredHeight).coerceAtLeast(0))
        params.x = baseX
        params.y = baseY

        try {
            windows.addView(container, params)
            pillView = container
            updateBoundsSnapshot(container)
            if (OverlayBurnInPrefs.current(context).enabled) {
                main.postDelayed(burnInDimRunnable, OverlayBurnInPolicy.IDLE_DIM_DELAY_MS)
            }
        } catch (error: Exception) {
            cancelBurnInTimers()
            pillView = null
            pillBounds = null
            android.util.Log.w("FGAA", "Unable to show remote session badge overlay", error)
        }
    }

    fun hide() {
        cancelBurnInTimers()
        pillView?.let { view ->
            view.animate().cancel()
            runCatching { windows.removeViewImmediate(view) }
                .onFailure { android.util.Log.w("FGAA", "Unable to remove remote session badge overlay", it) }
        }
        pillView = null
        pillBounds = null
        burnInDimmed = false
        burnInShiftStep = 0
    }

    fun destroy() {
        destroyed = true
        currentState = null
        hide()
    }
}

/**
 * Pure JVM-testable mutual exclusion policy guaranteeing at most ONE floating button window
 * even when both [LocalInputService] and [LocalShizukuSessionService] are alive simultaneously.
 *
 * Every compound mutation executes atomically with a SINGLE [reconcile] pass and monotonic
 * [hostGeneration] so no intermediate host transition can ever be dropped (Astra P1 #3).
 */
internal class OverlayCoordinatorState<H : Any> {
    var accessibilityHost: H? = null
        private set
    var serviceHost: H? = null
        private set
    var localShizukuActive: Boolean = false
        private set
    var localAccessibilityCaptureActive: Boolean = false
        private set
    var overlayPermissionGranted: Boolean = false
        private set
    var activeHost: H? = null
        private set
    var activeHostType: OverlayHostType = OverlayHostType.NONE
        private set
    var hostGeneration: Long = 0L
        private set

    data class Transition<H : Any>(
        val previousHost: H?,
        val nextHost: H?,
        val nextType: OverlayHostType,
        val changed: Boolean,
        val generation: Long,
    )

    fun registerAccessibilityHost(host: H): Transition<H> {
        accessibilityHost = host
        return reconcile()
    }

    fun unregisterAccessibilityHost(host: H): Transition<H>? {
        if (accessibilityHost !== host) return null
        accessibilityHost = null
        return reconcile()
    }

    /** Atomic compound update for Service host registration + overlay permission (single reconcile). */
    fun registerServiceHost(host: H, overlayGranted: Boolean): Transition<H> {
        serviceHost = host
        overlayPermissionGranted = overlayGranted
        return reconcile()
    }

    /** Atomic compound update for Service host teardown + Shizuku inactive (single reconcile). */
    fun unregisterServiceHost(host: H): Transition<H>? {
        if (serviceHost !== host) return null
        serviceHost = null
        localShizukuActive = false
        return reconcile()
    }

    fun setAccessibilityHost(host: H?): Transition<H> {
        accessibilityHost = host
        return reconcile()
    }

    fun setServiceHost(host: H?): Transition<H> {
        serviceHost = host
        return reconcile()
    }

    fun setLocalShizukuState(active: Boolean, overlayGranted: Boolean): Transition<H> {
        localShizukuActive = active
        overlayPermissionGranted = overlayGranted
        return reconcile()
    }

    fun setLocalAccessibilityCaptureActive(active: Boolean): Transition<H> {
        localAccessibilityCaptureActive = active
        return reconcile()
    }

    fun setOverlayPermissionGranted(granted: Boolean): Transition<H> {
        overlayPermissionGranted = granted
        return reconcile()
    }

    private fun reconcile(): Transition<H> {
        val desiredPair: Pair<H?, OverlayHostType> = when {
            localShizukuActive && serviceHost != null && overlayPermissionGranted ->
                serviceHost to OverlayHostType.APPLICATION_OVERLAY
            localShizukuActive && accessibilityHost != null ->
                accessibilityHost to OverlayHostType.ACCESSIBILITY_OVERLAY
            localAccessibilityCaptureActive && accessibilityHost != null ->
                accessibilityHost to OverlayHostType.ACCESSIBILITY_OVERLAY
            else ->
                null to OverlayHostType.NONE
        }
        val (desiredHost, desiredType) = desiredPair
        val prev = activeHost
        val changed = prev !== desiredHost || activeHostType != desiredType
        if (changed) {
            hostGeneration += 1L
        }
        activeHost = desiredHost
        activeHostType = desiredType
        return Transition(
            previousHost = prev,
            nextHost = desiredHost,
            nextType = desiredType,
            changed = changed,
            generation = hostGeneration,
        )
    }
}

/**
 * Pure JVM-testable lifecycle driver implementing Astra P1 #3's dual-check transition semantics:
 * always compares actual [activeHost] against `transition.nextHost` (never trusting `transition.changed` alone),
 * destroys the prior controls BEFORE creating the replacement, and binds host generation strictly.
 */
internal class OverlayCoordinatorDriver<H : Any, C : Any>(
    private val isHostAlive: (H) -> Boolean,
    private val onBeforeSwitch: (nextGeneration: Long) -> Unit,
    private val onDestroyInstance: (C) -> Unit,
    private val onCreateInstance: (host: H, generation: Long) -> C,
    private val onRefreshInstance: (C) -> Unit,
    private val onClearedToNone: () -> Unit,
) {
    var activeHost: H? = null
        private set
    var activeInstance: C? = null
        private set
    var activeGeneration: Long = 0L
        private set

    fun applyTransition(transition: OverlayCoordinatorState.Transition<H>): Boolean {
        val nextHost = transition.nextHost
        val nextAlive = nextHost != null && isHostAlive(nextHost)
        val effectiveNextHost = if (transition.nextType != OverlayHostType.NONE && nextAlive) nextHost else null

        val actualMismatch = activeHost !== effectiveNextHost ||
            (effectiveNextHost == null && activeInstance != null) ||
            (effectiveNextHost != null && activeInstance == null)

        if (!transition.changed && !actualMismatch) {
            activeInstance?.let(onRefreshInstance)
            return false
        }

        // Bump generation / reset barrier BEFORE tearing down old controls.
        val nextGen = maxOf(transition.generation, activeGeneration + 1L)
        activeGeneration = nextGen
        onBeforeSwitch(nextGen)

        // Always tear down previous instance BEFORE creating replacement so 2 windows can never coexist.
        activeInstance?.let(onDestroyInstance)
        activeInstance = null
        activeHost = null

        if (effectiveNextHost == null) {
            onClearedToNone()
            return true
        }

        val created = onCreateInstance(effectiveNextHost, nextGen)
        activeHost = effectiveNextHost
        activeInstance = created
        onRefreshInstance(created)
        return true
    }
}

/**
 * Single process-wide coordinator owning the sole active [RunControls] instance.
 * Replaces direct `LocalInputService.instance?.refreshRunControls()` calls.
 */
internal object RunControlsCoordinator {
    private val main = Handler(Looper.getMainLooper())
    private val stateLock = Any()
    private val state = OverlayCoordinatorState<OverlayHost>()

    @Volatile private var controls: RunControls? = null
    @Volatile private var remoteBadgeOverlay: RemoteSessionBadgeOverlay? = null
    @Volatile private var remoteSessionBadge: RemoteSessionBadgeState? = null
    @Volatile private var activeControlsHost: OverlayHost? = null
    @Volatile private var activeHostGeneration: Long = 0L
    @Volatile private var foregroundPackage: String = ""
    @Volatile private var screenInteractive: Boolean = true
    @Volatile private var screenLocked: Boolean = false
    @Volatile private var targetPackage: String = ""

    private var scheduledRestoreRunnable: Runnable? = null
    private var scheduledA11yRestoreRunnable: Runnable? = null
    private var a11yInputHidden: Boolean = false

    private val antiSelfTapBarrier = AntiSelfTapBarrier(
        hideWaitMs = 90L,
        restoreDelayMs = 100L,
        onHide = { expectedGeneration -> hideOverlaySynchronously(expectedGeneration) },
        onSleep = { ms -> runCatching { Thread.sleep(ms) } },
        onScheduleRestore = { delayMs, action ->
            val runnable = Runnable { action() }
            synchronized(stateLock) {
                scheduledRestoreRunnable?.let { main.removeCallbacks(it) }
                scheduledRestoreRunnable = runnable
            }
            main.postDelayed(runnable, delayMs)
        },
        onCancelScheduledRestore = {
            synchronized(stateLock) {
                scheduledRestoreRunnable?.let { main.removeCallbacks(it) }
                scheduledRestoreRunnable = null
            }
        },
        onRestore = { expectedGeneration ->
            main.post {
                if (expectedGeneration != activeHostGeneration) return@post
                controls?.setBarrierHidden(false)
                controls?.refresh()
                remoteBadgeOverlay?.setBarrierHidden(false)
            }
        },
    )

    private val hostDriver = OverlayCoordinatorDriver<OverlayHost, Pair<RunControls, RemoteSessionBadgeOverlay>>(
        isHostAlive = { host -> host.isAlive() },
        onBeforeSwitch = { nextGen ->
            activeHostGeneration = nextGen
            antiSelfTapBarrier.reset(nextGen)
            synchronized(stateLock) {
                scheduledA11yRestoreRunnable?.let { main.removeCallbacks(it) }
                scheduledA11yRestoreRunnable = null
                a11yInputHidden = false
            }
            if (controls != null) {
                android.util.Log.i(
                    "FGAA",
                    "RunControlsCoordinator host transition gen=$nextGen (workbenchOpen=${controls?.isWorkbenchShowing == true})",
                )
            }
        },
        onDestroyInstance = { (oldControls, oldBadge) ->
            remoteBadgeOverlay = null
            controls = null
            activeControlsHost = null
            runCatching { oldBadge.destroy() }
                .onFailure { android.util.Log.w("FGAA", "Unable to destroy previous remote badge", it) }
            runCatching { oldControls.destroy() }
                .onFailure { android.util.Log.w("FGAA", "Unable to destroy previous run controls", it) }
        },
        onCreateInstance = { nextHost, nextGen ->
            val nextControls = RunControls(nextHost, hostGeneration = nextGen)
            val nextBadge = RemoteSessionBadgeOverlay(nextHost) { badgeState ->
                NativeFgaBridge.revokeRemoteAgentSessionsFromOverlay(
                    instanceId = badgeState.instanceId.orEmpty(),
                    sessionId = badgeState.sessionId.orEmpty(),
                )
            }
            controls = nextControls
            remoteBadgeOverlay = nextBadge
            activeControlsHost = nextHost
            nextControls to nextBadge
        },
        onRefreshInstance = { (curControls, curBadge) ->
            notifyForegroundToActiveControlsOnMain()
            runCatching { curControls.refresh() }
                .onFailure { android.util.Log.w("FGAA", "Unable to show run controls", it) }
            runCatching { curBadge.refresh(remoteSessionBadge) }
                .onFailure { android.util.Log.w("FGAA", "Unable to show remote session badge", it) }
        },
        onClearedToNone = {
            synchronized(stateLock) {
                foregroundPackage = ""
                screenInteractive = true
                screenLocked = false
                targetPackage = ""
            }
        },
    )

    fun registerAccessibilityHost(host: OverlayHost) {
        postOnMain {
            val transition = synchronized(stateLock) { state.registerAccessibilityHost(host) }
            applyTransitionOnMain(transition)
        }
    }

    fun unregisterAccessibilityHost(host: OverlayHost) {
        postOnMain {
            val transition = synchronized(stateLock) { state.unregisterAccessibilityHost(host) }
            if (transition != null) applyTransitionOnMain(transition)
        }
    }

    fun registerServiceHost(host: OverlayHost, overlayGranted: Boolean) {
        postOnMain {
            // Single atomic reconcile (Astra P1 #3).
            val transition = synchronized(stateLock) { state.registerServiceHost(host, overlayGranted) }
            applyTransitionOnMain(transition)
        }
    }

    fun unregisterServiceHost(host: OverlayHost) {
        postOnMain {
            // Single atomic reconcile (Astra P1 #3).
            val transition = synchronized(stateLock) { state.unregisterServiceHost(host) }
            if (transition != null) applyTransitionOnMain(transition)
        }
    }

    fun updateLocalShizukuOverlayState(active: Boolean, overlayGranted: Boolean) {
        postOnMain {
            val transition = synchronized(stateLock) {
                state.setLocalShizukuState(active = active, overlayGranted = overlayGranted)
            }
            applyTransitionOnMain(transition)
        }
    }

    fun updateLocalAccessibilityOverlayState(active: Boolean) {
        postOnMain {
            val transition = synchronized(stateLock) {
                state.setLocalAccessibilityCaptureActive(active)
            }
            applyTransitionOnMain(transition)
        }
    }

    fun resetForegroundState() {
        val changed = synchronized(stateLock) {
            val same = foregroundPackage.isEmpty() &&
                screenInteractive &&
                !screenLocked &&
                targetPackage.isEmpty()
            foregroundPackage = ""
            screenInteractive = true
            screenLocked = false
            targetPackage = ""
            !same
        }
        if (changed) {
            postOnMain {
                notifyForegroundToActiveControlsOnMain()
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls after foreground reset", it) }
                runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh remote badge after foreground reset", it) }
            }
        }
    }

    fun updateForegroundState(
        packageName: String?,
        screenInteractive: Boolean,
        screenLocked: Boolean,
        targetPackage: String = "",
    ) {
        val normalizedPkg = packageName?.trim().orEmpty()
        val normalizedTarget = targetPackage.trim()
        val changed = synchronized(stateLock) {
            val same = this.foregroundPackage == normalizedPkg &&
                this.screenInteractive == screenInteractive &&
                this.screenLocked == screenLocked &&
                this.targetPackage == normalizedTarget
            if (!same) {
                this.foregroundPackage = normalizedPkg
                this.screenInteractive = screenInteractive
                this.screenLocked = screenLocked
                this.targetPackage = normalizedTarget
            }
            !same
        }
        if (changed) {
            postOnMain {
                notifyForegroundToActiveControlsOnMain()
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls on foreground state change", it) }
                runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh remote badge on foreground state change", it) }
            }
        }
    }

    /**
     * Flushes the latest published state without replaying an earlier push over a newer poll.
     * Synchronously waits (up to [timeoutMs]) for the Android main
     * thread to attach or remove the floating overlay window. Used by synchronous Binder push
     * callbacks from [LocalShizukuService] so `WindowManager.addView` completes BEFORE the
     * sync-binder transaction returns (preventing aggressive OEM freezers from re-freezing the app
     * before the overlay window becomes visible).
     */
    fun flushForegroundState(timeoutMs: Long = 350L) {
        val flushAction = {
            notifyForegroundToActiveControlsOnMain()
            runCatching { controls?.refresh() }
                .onFailure { android.util.Log.w("FGAA", "Unable to flush run controls on foreground push", it) }
            runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                .onFailure { android.util.Log.w("FGAA", "Unable to flush remote badge on foreground push", it) }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            flushAction()
            return
        }
        val latch = java.util.concurrent.CountDownLatch(1)
        main.post {
            try {
                flushAction()
            } finally {
                latch.countDown()
            }
        }
        runCatching { latch.await(timeoutMs.coerceAtLeast(1L), java.util.concurrent.TimeUnit.MILLISECONDS) }
    }

    fun updateForegroundPackage(packageName: String?) {
        val normalizedPkg = packageName?.trim().orEmpty()
        val changed = synchronized(stateLock) {
            if (this.foregroundPackage == normalizedPkg) {
                false
            } else {
                this.foregroundPackage = normalizedPkg
                true
            }
        }
        if (changed) {
            postOnMain {
                notifyForegroundToActiveControlsOnMain()
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls on foreground package change", it) }
                runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh remote badge on foreground package change", it) }
            }
        }
    }

    fun updateScreenPowerState(screenInteractive: Boolean, screenLocked: Boolean) {
        val changed = synchronized(stateLock) {
            if (this.screenInteractive == screenInteractive && this.screenLocked == screenLocked) {
                false
            } else {
                this.screenInteractive = screenInteractive
                this.screenLocked = screenLocked
                true
            }
        }
        if (changed) {
            postOnMain {
                notifyForegroundToActiveControlsOnMain()
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls on screen power change", it) }
                runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh remote badge on screen power change", it) }
            }
        }
    }

    private fun notifyForegroundToActiveControlsOnMain() {
        val pkg = currentForegroundPackage()
        val inferredServer = OverlayVisibilityPolicy.inferServerFromPackage(pkg)
        val visible = shouldShowForForeground() && !NativeFgaBridge.isOverlayHidden()
        runCatching { controls?.onVisibilityOrForegroundChanged(visible = visible, inferredServer = inferredServer) }
            .onFailure { android.util.Log.w("FGAA", "Unable to propagate foreground visibility to controls", it) }
    }

    fun shouldShowForForeground(): Boolean = synchronized(stateLock) {
        OverlayVisibilityPolicy.shouldShowOverlay(
            foregroundPackage = foregroundPackage,
            screenInteractive = screenInteractive,
            screenLocked = screenLocked,
            inputHidden = false,
            barrierHidden = false,
            bridgeOverlayHidden = false,
            targetPackage = targetPackage,
        )
    }

    fun currentForegroundPackage(): String = synchronized(stateLock) { foregroundPackage }

    fun inferredForegroundServer(): String? =
        OverlayVisibilityPolicy.inferServerFromPackage(currentForegroundPackage())

    fun updateRemoteSessionBadge(badge: RemoteSessionBadgeState?) {
        val changed = synchronized(stateLock) {
            if (remoteSessionBadge == badge) {
                false
            } else {
                remoteSessionBadge = badge
                true
            }
        }
        if (changed) {
            postOnMain {
                runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                    .onFailure { android.util.Log.w("FGAA", "Unable to update remote session badge", it) }
            }
        }
    }

    fun currentRemoteSessionBadge(): RemoteSessionBadgeState? =
        synchronized(stateLock) { remoteSessionBadge }

    fun refresh() {
        postOnMain {
            val currentHost = activeControlsHost
            if (currentHost != null && !currentHost.isAlive()) {
                val transition = synchronized(stateLock) {
                    if (state.serviceHost === currentHost) state.setOverlayPermissionGranted(false)
                    else state.setAccessibilityHost(null)
                }
                applyTransitionOnMain(transition)
                return@postOnMain
            }
            notifyForegroundToActiveControlsOnMain()
            runCatching { controls?.refresh() }
                .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls", it) }
            runCatching { remoteBadgeOverlay?.refresh(remoteSessionBadge) }
                .onFailure { android.util.Log.w("FGAA", "Unable to refresh remote session badge", it) }
            BattleMemoryLifecycleRuntime.onGuardStateChanged()
        }
    }

    fun activeHostType(): OverlayHostType = synchronized(stateLock) { state.activeHostType }

    fun isShowing(): Boolean = controls?.isShowing == true

    fun isOverlayTemporarilyHidden(): Boolean = controls?.isTemporarilyHidden == true

    fun isDetecting(): Boolean = controls?.isDetecting == true

    /** True while the full-screen interactive workbench dialog is visible/submitting (Astra P1 #5). */
    fun isWorkbenchInteractive(): Boolean = controls?.isWorkbenchShowing == true

    private fun activeOverlayRegions(): List<OverlayBounds> = buildList(2) {
        controls?.currentScreenBounds()?.let(::add)
        remoteBadgeOverlay?.currentScreenBounds()?.let(::add)
    }

    /**
     * Called by [LocalInputService] on the main thread before dispatching an accessibility gesture.
     * Unified with Shizuku safety barrier (Astra P1 #5):
     * - Blocks display-0 gesture dispatch whenever the interactive workbench dialog is open.
     * - Checks overlap against BOTH [RunControls.panel] AND [RemoteSessionBadgeOverlay].
     * - Binds hide & restore strictly to [activeHostGeneration].
     */
    fun prepareGestureInput(
        gesture: GestureDescription,
        onBlocked: (reason: String) -> Unit = {},
        action: () -> Unit,
    ) {
        if (isWorkbenchInteractive()) {
            onBlocked("Overlay workbench is interactive; display-0 input paused")
            return
        }
        val current = controls
        if (current == null || activeHostType() != OverlayHostType.ACCESSIBILITY_OVERLAY) {
            action()
            return
        }
        synchronized(stateLock) {
            scheduledA11yRestoreRunnable?.let { main.removeCallbacks(it) }
            scheduledA11yRestoreRunnable = null
        }
        val regions = activeOverlayRegions()
        val marginPx = (4f * current.displayDensity()).roundToInt().coerceAtLeast(4)
        val overlaps = regions.isNotEmpty() && (0 until gesture.strokeCount).any { index ->
            val bounds = RectF()
            gesture.getStroke(index).path.computeBounds(bounds, true)
            regions.any { region ->
                region.intersectsRect(bounds.left, bounds.top, bounds.right, bounds.bottom, marginPx)
            }
        }
        if (overlaps) {
            val expectedGeneration = activeHostGeneration
            a11yInputHidden = true
            current.setInputHidden(true)
            remoteBadgeOverlay?.setInputHidden(true)
            main.postDelayed(
                {
                    if (expectedGeneration != activeHostGeneration) {
                        onBlocked("Overlay host changed during gesture barrier")
                        return@postDelayed
                    }
                    if (isWorkbenchInteractive()) {
                        onBlocked("Overlay workbench opened during gesture barrier")
                        return@postDelayed
                    }
                    action()
                },
                100L,
            )
        } else {
            action()
        }
    }

    /** Called by [LocalInputService] on the main thread when accessibility input finishes. */
    fun setAccessibilityInputActive(active: Boolean) {
        synchronized(stateLock) {
            scheduledA11yRestoreRunnable?.let { main.removeCallbacks(it) }
            scheduledA11yRestoreRunnable = null
        }
        if (active || !a11yInputHidden) return
        val expectedGeneration = activeHostGeneration
        val runnable = Runnable {
            if (expectedGeneration != activeHostGeneration) return@Runnable
            a11yInputHidden = false
            controls?.setInputHidden(false)
            remoteBadgeOverlay?.setInputHidden(false)
        }
        synchronized(stateLock) {
            scheduledA11yRestoreRunnable = runnable
        }
        main.postDelayed(runnable, 100L)
    }

    /**
     * Called on Maa's worker thread before [LocalShizukuCapture] injects a touch event on display 0.
     * - Immediately returns `blocked = true` if the workbench dialog is interactive.
     * - Non-overlapping touches return immediately with 0ms delay and no main-thread round-trip.
     * - Overlapping touches (against BOTH RunControls pill AND RemoteSessionBadgeOverlay) hide
     *   synchronously within 250ms and wait 90ms; if hide times out, returns `blocked = true`!
     */
    fun prepareShizukuTouchBarrier(method: Int, x: Int, y: Int): AntiSelfTapDecision {
        val workbenchOpen = isWorkbenchInteractive()
        if (workbenchOpen) {
            return antiSelfTapBarrier.beforeTouch(
                method = method,
                x = x,
                y = y,
                overlayRegions = emptyList(),
                marginPx = 0,
                workbenchInteractive = true,
            )
        }
        val current = controls ?: return AntiSelfTapDecision(false, false, 0L)
        val marginPx = (4f * current.displayDensity()).roundToInt().coerceAtLeast(4)
        val regions = activeOverlayRegions()
        return antiSelfTapBarrier.beforeTouch(
            method = method,
            x = x,
            y = y,
            overlayRegions = regions,
            marginPx = marginPx,
            workbenchInteractive = false,
        )
    }

    fun onShizukuTouchContactsUpdated(activeContacts: Int) {
        antiSelfTapBarrier.onContactsUpdated(activeContacts)
    }

    fun onShizukuTouchesCancelled() {
        antiSelfTapBarrier.onTouchesCancelled()
    }

    private fun hideOverlaySynchronously(expectedGeneration: Long): Boolean =
        AntiSelfTapBarrier.hideSynchronouslyWithTimeout(
            timeoutMs = AntiSelfTapBarrier.HIDE_SYNC_TIMEOUT_MS,
            isMainThread = Looper.myLooper() == Looper.getMainLooper(),
            postToMain = { runnable -> main.post(runnable) },
            hideAction = {
                if (expectedGeneration != activeHostGeneration) {
                    false
                } else {
                    controls?.setBarrierHidden(true)
                    remoteBadgeOverlay?.setBarrierHidden(true)
                    true
                }
            },
        )

    private fun applyTransitionOnMain(transition: OverlayCoordinatorState.Transition<OverlayHost>) {
        hostDriver.applyTransition(transition)
    }

    private fun postOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block()
        else main.post(block)
    }
}
