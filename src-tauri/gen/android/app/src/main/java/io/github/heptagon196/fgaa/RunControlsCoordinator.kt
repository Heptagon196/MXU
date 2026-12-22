package io.github.heptagon196.fgaa

import android.accessibilityservice.GestureDescription
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * Pure JVM-testable mutual exclusion policy guaranteeing at most ONE floating button window
 * even when both [LocalInputService] and [LocalShizukuSessionService] are alive simultaneously.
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

    data class Transition<H : Any>(
        val previousHost: H?,
        val nextHost: H?,
        val nextType: OverlayHostType,
        val changed: Boolean,
    )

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
        activeHost = desiredHost
        activeHostType = desiredType
        return Transition(previousHost = prev, nextHost = desiredHost, nextType = desiredType, changed = changed)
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
    @Volatile private var activeControlsHost: OverlayHost? = null
    @Volatile private var foregroundPackage: String = ""
    @Volatile private var screenInteractive: Boolean = true
    @Volatile private var screenLocked: Boolean = false
    @Volatile private var targetPackage: String = ""

    private var scheduledRestoreRunnable: Runnable? = null

    private val antiSelfTapBarrier = AntiSelfTapBarrier(
        hideWaitMs = 90L,
        restoreDelayMs = 100L,
        onHide = { hideOverlaySynchronously() },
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
        onRestore = {
            main.post {
                controls?.setBarrierHidden(false)
                controls?.refresh()
            }
        },
    )

    fun registerAccessibilityHost(host: OverlayHost) {
        postOnMain {
            val transition = synchronized(stateLock) { state.setAccessibilityHost(host) }
            applyTransitionOnMain(transition)
        }
    }

    fun unregisterAccessibilityHost(host: OverlayHost) {
        postOnMain {
            val transition = synchronized(stateLock) {
                if (state.accessibilityHost === host) state.setAccessibilityHost(null)
                else null
            }
            if (transition != null) applyTransitionOnMain(transition)
        }
    }

    fun registerServiceHost(host: OverlayHost, overlayGranted: Boolean) {
        postOnMain {
            val transition = synchronized(stateLock) {
                state.setOverlayPermissionGranted(overlayGranted)
                state.setServiceHost(host)
            }
            applyTransitionOnMain(transition)
        }
    }

    fun unregisterServiceHost(host: OverlayHost) {
        postOnMain {
            val transition = synchronized(stateLock) {
                if (state.serviceHost === host) {
                    state.setLocalShizukuState(active = false, overlayGranted = state.overlayPermissionGranted)
                    state.setServiceHost(null)
                } else null
            }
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
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls after foreground reset", it) }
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
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls on foreground state change", it) }
            }
        }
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
                runCatching { controls?.refresh() }
                    .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls on foreground package change", it) }
            }
        }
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
            runCatching { controls?.refresh() }
                .onFailure { android.util.Log.w("FGAA", "Unable to refresh run controls", it) }
        }
    }

    fun activeHostType(): OverlayHostType = synchronized(stateLock) { state.activeHostType }

    fun isShowing(): Boolean = controls?.isShowing == true

    fun isDetecting(): Boolean = controls?.isDetecting == true

    /** Called by [LocalInputService] on the main thread before dispatching an accessibility gesture. */
    fun prepareGestureInput(gesture: GestureDescription, action: () -> Unit) {
        val current = controls
        if (current != null && activeHostType() == OverlayHostType.ACCESSIBILITY_OVERLAY) {
            current.prepareInput(gesture, action)
        } else {
            action()
        }
    }

    /** Called by [LocalInputService] on the main thread when accessibility input finishes. */
    fun setAccessibilityInputActive(active: Boolean) {
        val current = controls
        if (current != null && activeHostType() == OverlayHostType.ACCESSIBILITY_OVERLAY) {
            current.setInputActive(active)
        }
    }

    /**
     * Called on Maa's worker thread before [LocalShizukuCapture] injects a touch event on display 0.
     * Non-overlapping touches return immediately with 0ms delay and no main-thread round-trip.
     * Overlapping touches hide the overlay synchronously and wait 90ms for InputDispatcher propagation.
     */
    fun prepareShizukuTouchBarrier(method: Int, x: Int, y: Int): AntiSelfTapDecision {
        val current = controls ?: return AntiSelfTapDecision(false, false, 0L)
        val bounds = current.currentScreenBounds()
        val marginPx = (4f * current.displayDensity()).roundToInt().coerceAtLeast(4)
        return antiSelfTapBarrier.beforeTouch(method, x, y, bounds, marginPx)
    }

    fun onShizukuTouchContactsUpdated(activeContacts: Int) {
        antiSelfTapBarrier.onContactsUpdated(activeContacts)
    }

    fun onShizukuTouchesCancelled() {
        antiSelfTapBarrier.onTouchesCancelled()
    }

    private fun hideOverlaySynchronously() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            controls?.setBarrierHidden(true)
            return
        }
        val latch = CountDownLatch(1)
        main.post {
            try {
                controls?.setBarrierHidden(true)
            } finally {
                latch.countDown()
            }
        }
        latch.await(250, TimeUnit.MILLISECONDS)
    }

    private fun applyTransitionOnMain(transition: OverlayCoordinatorState.Transition<OverlayHost>) {
        if (!transition.changed) {
            runCatching { controls?.refresh() }
            return
        }
        antiSelfTapBarrier.reset()
        // Always tear down previous RunControls BEFORE creating the replacement so
        // two floating windows can never exist on screen at the same time.
        controls?.let { old ->
            runCatching { old.destroy() }
                .onFailure { android.util.Log.w("FGAA", "Unable to destroy previous run controls", it) }
        }
        controls = null
        activeControlsHost = null

        if (transition.nextType == OverlayHostType.NONE) {
            synchronized(stateLock) {
                foregroundPackage = ""
                screenInteractive = true
                screenLocked = false
                targetPackage = ""
            }
            return
        }

        val nextHost = transition.nextHost
        if (nextHost != null && nextHost.isAlive()) {
            val nextControls = RunControls(nextHost)
            controls = nextControls
            activeControlsHost = nextHost
            runCatching { nextControls.refresh() }
                .onFailure { android.util.Log.w("FGAA", "Unable to show run controls", it) }
        }
    }

    private fun postOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block()
        else main.post(block)
    }
}
