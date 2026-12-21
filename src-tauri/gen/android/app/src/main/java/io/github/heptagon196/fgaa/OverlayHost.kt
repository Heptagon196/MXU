package io.github.heptagon196.fgaa

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager

/** Type of window host currently displaying FGAA floating controls. */
enum class OverlayHostType {
    NONE,
    ACCESSIBILITY_OVERLAY,
    APPLICATION_OVERLAY,
}

/**
 * Decouples [RunControls], [OverlayLauncher], and [CurrentPageLauncher] from [LocalInputService].
 */
internal interface OverlayHost {
    val context: Context
    val windowType: Int
    val hostType: OverlayHostType
    fun dimensions(): DisplayMetrics
    fun isAlive(): Boolean
}

/** Host backed by [LocalInputService] (`TYPE_ACCESSIBILITY_OVERLAY`). */
internal class AccessibilityOverlayHost(private val service: LocalInputService) : OverlayHost {
    override val context: Context get() = service
    override val windowType: Int = WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY
    override val hostType: OverlayHostType = OverlayHostType.ACCESSIBILITY_OVERLAY
    override fun dimensions(): DisplayMetrics = service.dimensions()
    override fun isAlive(): Boolean = LocalInputService.instance === service
}

/** Host backed by [LocalShizukuSessionService] (`TYPE_APPLICATION_OVERLAY`). */
internal class ServiceOverlayHost(private val service: LocalShizukuSessionService) : OverlayHost {
    override val context: Context get() = service
    @Suppress("DEPRECATION")
    override val windowType: Int =
        if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else WindowManager.LayoutParams.TYPE_PHONE
    override val hostType: OverlayHostType = OverlayHostType.APPLICATION_OVERLAY

    @Suppress("DEPRECATION")
    override fun dimensions(): DisplayMetrics {
        val display = service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: error("Default display unavailable")
        return DisplayMetrics().also { display.getRealMetrics(it) }
    }

    override fun isAlive(): Boolean =
        LocalShizukuSessionService.instance === service &&
            (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(service))
}

/** Screen-space bounding box of the floating controls window in physical display pixels. */
data class OverlayBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    fun containsWithMargin(x: Int, y: Int, marginPx: Int): Boolean {
        val m = marginPx.coerceAtLeast(0)
        return x >= left - m && x <= right + m && y >= top - m && y <= bottom + m
    }
}

/** Result of evaluating the anti-self-tap barrier prior to injecting a touch event. */
data class AntiSelfTapDecision(
    val overlapped: Boolean,
    val triggeredHide: Boolean,
    val waitMs: Long,
)

/**
 * Pure state machine for the Shizuku default-display anti-self-tap barrier:
 * - On TOUCH_DOWN (6) or TOUCH_MOVE (7), checks overlap with [OverlayBounds] expanded by 4dp margin.
 * - On first overlapping touch, hides overlay immediately and waits [hideWaitMs] (default 90ms)
 *   for InputDispatcher window-list propagation.
 * - Non-overlapping touches incur 0ms delay and do not hide the overlay.
 * - Multi-touch stays hidden until active contacts reach 0, then schedules restore after [restoreDelayMs] (100ms).
 */
internal class AntiSelfTapBarrier(
    private val hideWaitMs: Long = 90L,
    private val restoreDelayMs: Long = 100L,
    private val onHide: () -> Unit,
    private val onSleep: (Long) -> Unit,
    private val onScheduleRestore: (Long, () -> Unit) -> Unit,
    private val onCancelScheduledRestore: () -> Unit,
    private val onRestore: () -> Unit,
) {
    private val lock = Any()
    @Volatile var isHiddenForTouch: Boolean = false
        private set

    fun beforeTouch(
        method: Int,
        x: Int,
        y: Int,
        bounds: OverlayBounds?,
        marginPx: Int,
    ): AntiSelfTapDecision {
        if (method != 6 && method != 7) {
            return AntiSelfTapDecision(overlapped = false, triggeredHide = false, waitMs = 0L)
        }
        val shouldHideAndWait: Boolean
        val overlapped: Boolean
        synchronized(lock) {
            onCancelScheduledRestore()
            overlapped = bounds != null && bounds.containsWithMargin(x, y, marginPx)
            if (isHiddenForTouch) {
                return AntiSelfTapDecision(overlapped = overlapped, triggeredHide = false, waitMs = 0L)
            }
            if (!overlapped) {
                return AntiSelfTapDecision(overlapped = false, triggeredHide = false, waitMs = 0L)
            }
            isHiddenForTouch = true
            shouldHideAndWait = true
        }
        if (shouldHideAndWait) {
            onHide()
            if (hideWaitMs > 0L) {
                onSleep(hideWaitMs)
            }
        }
        return AntiSelfTapDecision(overlapped = true, triggeredHide = true, waitMs = hideWaitMs)
    }

    fun onContactsUpdated(activeContacts: Int) {
        synchronized(lock) {
            onCancelScheduledRestore()
            if (activeContacts <= 0 && isHiddenForTouch) {
                onScheduleRestore(restoreDelayMs) {
                    val shouldRestore = synchronized(lock) {
                        if (isHiddenForTouch) {
                            isHiddenForTouch = false
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldRestore) {
                        onRestore()
                    }
                }
            }
        }
    }

    fun onTouchesCancelled() = onContactsUpdated(0)

    fun reset() {
        synchronized(lock) {
            onCancelScheduledRestore()
            isHiddenForTouch = false
        }
    }
}
