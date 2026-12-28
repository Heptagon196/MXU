package io.github.heptagon196.fgaa

import android.app.Activity
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import java.lang.ref.WeakReference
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

/** Result returned by [ScreensaverRuntime.setEnabledDirect] / [NativeFgaBridge.setScreensaverDirectJson]. */
data class ScreensaverDirectResult(
    val ok: Boolean,
    val enabled: Boolean,
    val screensaverActive: Boolean,
    val canActivate: Boolean,
    val displayId: Int? = null,
    val lastExitReason: String = ScreensaverExitReason.NONE.name,
    val code: String? = null,
    val message: String,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        put("enabled", enabled)
        put("screensaverActive", screensaverActive)
        put("canActivate", canActivate)
        if (displayId != null) put("displayId", displayId) else put("displayId", JsonNull)
        put("lastExitReason", lastExitReason)
        code?.let { put("code", it) }
        put("message", message)
    }.toString()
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
    private val stateListeners = java.util.concurrent.CopyOnWriteArrayList<(Boolean, ScreensaverExitReason) -> Unit>()
    private var active = false
    private var uiPreviewPaused = false
    private var blackOverlayVisible = false
    private var currentBrightness: Float? = null
    private var savedState: WindowVisualState? = null
    private var lastExitReason: ScreensaverExitReason = ScreensaverExitReason.NONE
    private var refreshPreviewRequested = false

    fun isActive(): Boolean = synchronized(lock) { active }
    fun isUiPreviewPaused(): Boolean = synchronized(lock) { uiPreviewPaused }

    fun addStateListener(listener: (active: Boolean, reason: ScreensaverExitReason) -> Unit) {
        stateListeners.addIfAbsent(listener)
    }

    fun removeStateListener(listener: (active: Boolean, reason: ScreensaverExitReason) -> Unit) {
        stateListeners.remove(listener)
    }

    private fun notifyStateListeners(isActive: Boolean, reason: ScreensaverExitReason) {
        for (listener in stateListeners) {
            runCatching { listener(isActive, reason) }
        }
    }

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
        }
        notifyStateListeners(true, ScreensaverExitReason.NONE)
        return true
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
        notifyStateListeners(false, reason)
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
                cover.setOnClickListener(null)
                cover.visibility = View.GONE
                (cover.parent as? ViewGroup)?.removeView(cover)
            }
            overlayView = null
        }
    }

    fun detachOverlay() {
        runCatching { setBlackOverlayVisible(false) }
    }

    override fun requestImmediatePreviewRefresh() {
        onPreviewRefresh()
    }
}

/** Process-wide screensaver coordinator wired to MainActivity lifecycle and capture/task events. */
object ScreensaverRuntime {
    val controller = ScreensaverController()
    @Volatile private var mainActivityVisible = false
    @Volatile private var hostActivityRef: WeakReference<Activity>? = null
    @Volatile private var hostAdapter: ActivityScreensaverAdapter? = null

    private fun currentHostActivity(): Activity? = hostActivityRef?.get()

    fun attachActivity(activity: Activity, onPreviewRefresh: () -> Unit = {}) {
        hostActivityRef = WeakReference(activity)
        hostAdapter = ActivityScreensaverAdapter(
            activity = activity,
            onWakeTap = { wakeOnMainThread(ScreensaverExitReason.USER_WAKE) },
            onPreviewRefresh = onPreviewRefresh,
        )
    }

    fun addStateListener(listener: (active: Boolean, reason: ScreensaverExitReason) -> Unit) {
        controller.addStateListener(listener)
    }

    fun removeStateListener(listener: (active: Boolean, reason: ScreensaverExitReason) -> Unit) {
        controller.removeStateListener(listener)
    }

    fun onActivityResumed(activity: Activity) {
        if (currentHostActivity() === activity) {
            mainActivityVisible = true
        }
    }

    fun onActivityPaused(activity: Activity) {
        if (currentHostActivity() === activity) {
            mainActivityVisible = false
            controller.onActivityPaused(hostAdapter)
        }
    }

    fun onActivityDestroyed(activity: Activity) {
        val current = currentHostActivity()
        if (current === activity || current == null) {
            mainActivityVisible = false
            val adapter = hostAdapter
            controller.onActivityDestroyed(adapter)
            adapter?.detachOverlay()
            hostAdapter = null
            hostActivityRef = null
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
        val adapter = if (currentHostActivity() === activity && hostAdapter != null) {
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

    const val CODE_VIRTUAL_DISPLAY_NOT_ACTIVE = "VIRTUAL_DISPLAY_NOT_ACTIVE"
    const val CODE_MAIN_ACTIVITY_NOT_VISIBLE = "MAIN_ACTIVITY_NOT_VISIBLE"
    const val CODE_ACTIVE_FAULT = "ACTIVE_FAULT"
    const val CODE_INVALID_PAYLOAD = "INVALID_PAYLOAD"

    /** Direct JNI / remote screensaver toggle (API-06). */
    fun setEnabledDirect(
        enabled: Boolean,
        runOnMainSync: (() -> Unit) -> Unit,
    ): ScreensaverDirectResult {
        val virtualActive = runCatching { VirtualNativeCapture.active() }.getOrDefault(false)
        val virtualStatus = if (virtualActive) runCatching { VirtualNativeCapture.status() }.getOrNull() else null
        val displayId = virtualStatus?.optInt("display_id", -1)?.takeIf { it > 0 }
        val hasActiveFault = virtualStatus?.optString("error").orEmpty().isNotEmpty()
        val host = currentHostActivity()
        val activityVisible = mainActivityVisible && host != null && !host.isDestroyed

        return setEnabledDirectInternal(
            controller = controller,
            enabled = enabled,
            virtualDisplayRunning = virtualActive,
            mainActivityVisible = activityVisible,
            hasActiveFault = hasActiveFault,
            displayId = displayId,
            adapterProvider = {
                val activity = currentHostActivity()
                if (activity != null && !activity.isDestroyed) {
                    hostAdapter ?: ActivityScreensaverAdapter(
                        activity = activity,
                        onWakeTap = { wakeOnMainThread(ScreensaverExitReason.USER_WAKE) },
                    ).also { hostAdapter = it }
                } else {
                    null
                }
            },
            runOnMainSync = runOnMainSync,
        )
    }

    /** Pure JVM-testable core of [setEnabledDirect]. */
    internal fun setEnabledDirectInternal(
        controller: ScreensaverController,
        enabled: Boolean,
        virtualDisplayRunning: Boolean,
        mainActivityVisible: Boolean,
        hasActiveFault: Boolean,
        displayId: Int?,
        adapterProvider: () -> ScreensaverWindowAdapter?,
        runOnMainSync: (() -> Unit) -> Unit,
    ): ScreensaverDirectResult {
        val currentEligibility = ScreensaverEligibility(
            virtualDisplayRunning = virtualDisplayRunning,
            mainActivityVisible = mainActivityVisible,
            hasActiveFault = hasActiveFault,
        )
        if (!enabled) {
            if (controller.isActive()) {
                runOnMainSync {
                    controller.deactivate(ScreensaverExitReason.USER_WAKE, adapterProvider())
                }
            }
            val snap = controller.snapshot(currentEligibility)
            return ScreensaverDirectResult(
                ok = true,
                enabled = false,
                screensaverActive = snap.active,
                canActivate = snap.canActivate,
                displayId = displayId,
                lastExitReason = snap.lastExitReason.name,
                code = null,
                message = "In-app screensaver disabled",
            )
        }

        if (!virtualDisplayRunning) {
            val snap = controller.snapshot(currentEligibility)
            return ScreensaverDirectResult(
                ok = false,
                enabled = true,
                screensaverActive = snap.active,
                canActivate = false,
                displayId = null,
                lastExitReason = snap.lastExitReason.name,
                code = CODE_VIRTUAL_DISPLAY_NOT_ACTIVE,
                message = "In-app screensaver requires an active independent virtual display",
            )
        }
        if (hasActiveFault) {
            val snap = controller.snapshot(currentEligibility)
            return ScreensaverDirectResult(
                ok = false,
                enabled = true,
                screensaverActive = snap.active,
                canActivate = false,
                displayId = displayId,
                lastExitReason = snap.lastExitReason.name,
                code = CODE_ACTIVE_FAULT,
                message = "Cannot enable screensaver while virtual display has an active fault",
            )
        }
        if (!mainActivityVisible) {
            val snap = controller.snapshot(currentEligibility)
            return ScreensaverDirectResult(
                ok = false,
                enabled = true,
                screensaverActive = snap.active,
                canActivate = false,
                displayId = displayId,
                lastExitReason = snap.lastExitReason.name,
                code = CODE_MAIN_ACTIVITY_NOT_VISIBLE,
                message = "FGAA main activity must be visible to enable in-app screensaver",
            )
        }

        var activated = false
        runOnMainSync {
            val adapter = adapterProvider()
            if (adapter != null) {
                activated = controller.activate(currentEligibility, adapter)
            }
        }
        val snap = controller.snapshot(currentEligibility)
        return if (activated && snap.active) {
            ScreensaverDirectResult(
                ok = true,
                enabled = true,
                screensaverActive = true,
                canActivate = snap.canActivate,
                displayId = displayId,
                lastExitReason = snap.lastExitReason.name,
                code = null,
                message = "In-app screensaver enabled",
            )
        } else {
            ScreensaverDirectResult(
                ok = false,
                enabled = true,
                screensaverActive = snap.active,
                canActivate = snap.canActivate,
                displayId = displayId,
                lastExitReason = snap.lastExitReason.name,
                code = CODE_MAIN_ACTIVITY_NOT_VISIBLE,
                message = "Unable to bind FGAA window to enable in-app screensaver",
            )
        }
    }

    private fun wakeOnMainThread(reason: ScreensaverExitReason) {
        if (!controller.isActive()) return
        val activity = currentHostActivity()
        val adapter = hostAdapter
        if (activity != null && !activity.isDestroyed) {
            activity.runOnUiThread { controller.deactivate(reason, adapter) }
        } else {
            controller.deactivate(reason, null)
        }
    }
}
