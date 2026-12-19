package io.github.heptagon196.fgaa

import android.app.Activity
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Window attributes owned by the in-app screensaver.
 * Intentionally scoped strictly to screenBrightness + FLAG_KEEP_SCREEN_ON so SkillDisplayPlugin's
 * orientation/system-bars immersion and MainActivity's layoutInDisplayCutoutMode are never clobbered.
 */
data class WindowVisualState(
    val screenBrightness: Float,
    val keepScreenOn: Boolean,
)

/** Reason the in-app screensaver exited and restored window/preview state. */
enum class ScreensaverExitReason {
    NONE,
    USER_WAKE,
    ACTIVITY_PAUSED,
    APP_SWITCHED,
    ERROR_OR_FAULT,
    VIRTUAL_DISPLAY_STOPPED,
    TASK_ENDED,
    ACTIVITY_DESTROYED,
}

/** Preconditions required to activate the optional in-app screensaver. */
data class ScreensaverEligibility(
    val virtualDisplayRunning: Boolean,
    val mainActivityVisible: Boolean,
    val hasActiveFault: Boolean = false,
) {
    val canActivate: Boolean
        get() = virtualDisplayRunning && mainActivityVisible && !hasActiveFault
}

/** Snapshot of screensaver state for diagnostics and UI status. */
data class ScreensaverSnapshot(
    val active: Boolean,
    val canActivate: Boolean,
    val uiPreviewPaused: Boolean,
    val nativeCaptureUninterrupted: Boolean,
    val blackOverlayVisible: Boolean,
    val currentBrightness: Float?,
    val savedState: WindowVisualState?,
    val lastExitReason: ScreensaverExitReason,
    val refreshPreviewRequested: Boolean,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("active", active)
        put("canActivate", canActivate)
        put("uiPreviewPaused", uiPreviewPaused)
        put("nativeCaptureUninterrupted", nativeCaptureUninterrupted)
        put("blackOverlayVisible", blackOverlayVisible)
        if (currentBrightness != null) put("currentBrightness", currentBrightness.toDouble()) else put("currentBrightness", JsonNull)
        put("lastExitReason", lastExitReason.name)
        put("refreshPreviewRequested", refreshPreviewRequested)
    }
}

/** Platform window abstraction for pure JVM testing and safe Android main-thread binding. */
interface ScreensaverWindowAdapter {
    fun captureWindowState(): WindowVisualState
    fun applyScreensaverWindow(dimBrightness: Float, keepScreenOn: Boolean)
    fun restoreWindowState(state: WindowVisualState)
    fun setBlackOverlayVisible(visible: Boolean)
    fun requestImmediatePreviewRefresh()
}

/**
 * Pure state machine for the optional in-app screensaver:
 * - Only activates when virtual display is actively running AND FGAA main activity is visible
 *   with no active fault.
 * - Captures prior window brightness & keep-screen-on flag, switches to a black overlay with low
 *   window brightness, and pauses UI preview rendering while native capture continues uninterrupted.
 * - Guarantees idempotent, immediate restoration of prior brightness, window flags, and live
 *   preview refresh on user wake, activity pause/app switch, error/fault, virtual display stop,
 *   task end, or activity destruction.
 */
class ScreensaverController(
    private val dimBrightness: Float = 0.01f,
) {
    init {
        require(dimBrightness in 0.0f..1.0f) { "dimBrightness must be within [0.0, 1.0]" }
    }

    private val lock = Any()
    private var active = false
    private var uiPreviewPaused = false
    private var blackOverlayVisible = false
    private var currentBrightness: Float? = null
    private var savedState: WindowVisualState? = null
    private var lastExitReason: ScreensaverExitReason = ScreensaverExitReason.NONE
    private var refreshPreviewRequested = false

    fun isActive(): Boolean = synchronized(lock) { active }
    fun isUiPreviewPaused(): Boolean = synchronized(lock) { uiPreviewPaused }

    fun canActivate(eligibility: ScreensaverEligibility): Boolean = eligibility.canActivate

    fun activate(eligibility: ScreensaverEligibility, adapter: ScreensaverWindowAdapter): Boolean {
        synchronized(lock) {
            if (!eligibility.canActivate) return false
            if (active) return true // Idempotent: never overwrite savedState with dimmed brightness.
            val prior = adapter.captureWindowState()
            try {
                adapter.applyScreensaverWindow(dimBrightness, keepScreenOn = true)
                adapter.setBlackOverlayVisible(true)
            } catch (error: Throwable) {
                runCatching { adapter.setBlackOverlayVisible(false) }
                runCatching { adapter.restoreWindowState(prior) }
                throw error
            }
            savedState = prior
            active = true
            uiPreviewPaused = true
            blackOverlayVisible = true
            currentBrightness = dimBrightness
            lastExitReason = ScreensaverExitReason.NONE
            refreshPreviewRequested = false
            return true
        }
    }

    fun deactivate(reason: ScreensaverExitReason, adapter: ScreensaverWindowAdapter?): Boolean {
        val stateToRestore: WindowVisualState?
        synchronized(lock) {
            if (!active) return false // Idempotent: do not double-restore or clobber live brightness.
            stateToRestore = savedState
            active = false
            uiPreviewPaused = false
            blackOverlayVisible = false
            currentBrightness = stateToRestore?.screenBrightness
            savedState = null
            lastExitReason = reason
            refreshPreviewRequested = true
        }
        // Always attempt full restoration even if individual window operations fail.
        runCatching { adapter?.setBlackOverlayVisible(false) }
        if (stateToRestore != null) {
            runCatching { adapter?.restoreWindowState(stateToRestore) }
        }
        runCatching { adapter?.requestImmediatePreviewRefresh() }
        return true
    }

    fun onUserWake(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.USER_WAKE, adapter)

    fun onActivityPaused(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.ACTIVITY_PAUSED, adapter)

    fun onAppSwitched(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.APP_SWITCHED, adapter)

    fun onErrorOrFault(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.ERROR_OR_FAULT, adapter)

    fun onVirtualDisplayStopped(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.VIRTUAL_DISPLAY_STOPPED, adapter)

    fun onTaskEnded(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.TASK_ENDED, adapter)

    fun onActivityDestroyed(adapter: ScreensaverWindowAdapter?): Boolean =
        deactivate(ScreensaverExitReason.ACTIVITY_DESTROYED, adapter)

    fun consumePreviewRefreshFlag(): Boolean = synchronized(lock) {
        val value = refreshPreviewRequested
        refreshPreviewRequested = false
        value
    }

    fun snapshot(eligibility: ScreensaverEligibility): ScreensaverSnapshot = synchronized(lock) {
        ScreensaverSnapshot(
            active = active,
            canActivate = eligibility.canActivate,
            uiPreviewPaused = uiPreviewPaused,
            nativeCaptureUninterrupted = true,
            blackOverlayVisible = blackOverlayVisible,
            currentBrightness = currentBrightness,
            savedState = savedState,
            lastExitReason = lastExitReason,
            refreshPreviewRequested = refreshPreviewRequested,
        )
    }
}

/** Android Activity host wiring [ScreensaverController] strictly to screenBrightness + black overlay. */
internal class ActivityScreensaverAdapter(
    private val activity: Activity,
    private val onWakeTap: () -> Unit,
    private val onPreviewRefresh: () -> Unit = {},
) : ScreensaverWindowAdapter {
    private var overlayView: View? = null

    override fun captureWindowState(): WindowVisualState {
        val attrs = activity.window.attributes
        val keepOn = (attrs.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0
        return WindowVisualState(
            screenBrightness = attrs.screenBrightness,
            keepScreenOn = keepOn,
        )
    }

    override fun applyScreensaverWindow(dimBrightness: Float, keepScreenOn: Boolean) {
        val window = activity.window
        val attrs = window.attributes
        attrs.screenBrightness = dimBrightness
        window.attributes = attrs
        if (keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    override fun restoreWindowState(state: WindowVisualState) {
        val window = activity.window
        val attrs = window.attributes
        attrs.screenBrightness = state.screenBrightness
        window.attributes = attrs
        if (state.keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    override fun setBlackOverlayVisible(visible: Boolean) {
        val root = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
        if (visible) {
            if (overlayView == null) {
                val cover = View(activity).apply {
                    setBackgroundColor(Color.BLACK)
                    isClickable = true
                    isFocusable = true
                    contentDescription = "FGAA in-app screensaver; tap to wake"
                    setOnClickListener { onWakeTap() }
                }
                root.addView(
                    cover,
                    ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    ),
                )
                overlayView = cover
            }
            overlayView?.visibility = View.VISIBLE
            overlayView?.bringToFront()
        } else {
            overlayView?.let { cover ->
                cover.visibility = View.GONE
                (cover.parent as? ViewGroup)?.removeView(cover)
            }
            overlayView = null
        }
    }

    override fun requestImmediatePreviewRefresh() {
        onPreviewRefresh()
    }
}

/** Process-wide screensaver coordinator wired to MainActivity lifecycle and capture/task events. */
object ScreensaverRuntime {
    val controller = ScreensaverController()
    @Volatile private var mainActivityVisible = false
    @Volatile private var hostActivity: Activity? = null
    @Volatile private var hostAdapter: ActivityScreensaverAdapter? = null

    fun attachActivity(activity: Activity, onPreviewRefresh: () -> Unit = {}) {
        hostActivity = activity
        hostAdapter = ActivityScreensaverAdapter(
            activity = activity,
            onWakeTap = { wakeOnMainThread(ScreensaverExitReason.USER_WAKE) },
            onPreviewRefresh = onPreviewRefresh,
        )
    }

    fun onActivityResumed(activity: Activity) {
        if (hostActivity === activity) {
            mainActivityVisible = true
        }
    }

    fun onActivityPaused(activity: Activity) {
        if (hostActivity === activity) {
            mainActivityVisible = false
            controller.onActivityPaused(hostAdapter)
        }
    }

    fun onActivityDestroyed(activity: Activity) {
        if (hostActivity === activity) {
            mainActivityVisible = false
            controller.onActivityDestroyed(hostAdapter)
            hostAdapter = null
            hostActivity = null
        }
    }

    fun eligibility(
        virtualDisplayRunning: Boolean = VirtualNativeCapture.active(),
        hasActiveFault: Boolean = VirtualNativeCapture.status().optString("error").isNotEmpty(),
    ): ScreensaverEligibility = ScreensaverEligibility(
        virtualDisplayRunning = virtualDisplayRunning,
        mainActivityVisible = mainActivityVisible,
        hasActiveFault = hasActiveFault,
    )

    fun activate(activity: Activity): ScreensaverSnapshot {
        val adapter = if (hostActivity === activity && hostAdapter != null) {
            hostAdapter!!
        } else {
            attachActivity(activity)
            hostAdapter!!
        }
        val currentEligibility = eligibility()
        check(controller.activate(currentEligibility, adapter)) {
            "In-app screensaver requires an active independent virtual display while FGAA is visible"
        }
        return controller.snapshot(currentEligibility)
    }

    fun deactivate(reason: ScreensaverExitReason): ScreensaverSnapshot {
        wakeOnMainThread(reason)
        return controller.snapshot(eligibility())
    }

    fun onVirtualDisplayStopped() {
        wakeOnMainThread(ScreensaverExitReason.VIRTUAL_DISPLAY_STOPPED)
    }

    fun onErrorOrFault() {
        wakeOnMainThread(ScreensaverExitReason.ERROR_OR_FAULT)
    }

    fun onTaskEnded() {
        wakeOnMainThread(ScreensaverExitReason.TASK_ENDED)
    }

    fun statusJson(): JsonObject = controller.snapshot(eligibility()).toJson()

    private fun wakeOnMainThread(reason: ScreensaverExitReason) {
        if (!controller.isActive()) return
        val activity = hostActivity
        val adapter = hostAdapter
        if (activity != null && !activity.isDestroyed) {
            activity.runOnUiThread { controller.deactivate(reason, adapter) }
        } else {
            controller.deactivate(reason, null)
        }
    }
}
