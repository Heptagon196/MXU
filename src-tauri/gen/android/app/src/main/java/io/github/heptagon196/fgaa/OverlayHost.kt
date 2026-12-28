package io.github.heptagon196.fgaa

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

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

/** Screen-space bounding box of a floating overlay window in physical display pixels. */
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

    fun intersectsRect(rectLeft: Float, rectTop: Float, rectRight: Float, rectBottom: Float, marginPx: Int = 0): Boolean {
        val m = marginPx.coerceAtLeast(0).toFloat()
        return rectRight >= left - m && rectLeft <= right + m &&
            rectBottom >= top - m && rectTop <= bottom + m
    }
}

/** Result of evaluating the anti-self-tap barrier prior to injecting a touch event. */
data class AntiSelfTapDecision(
    val overlapped: Boolean,
    val triggeredHide: Boolean,
    val waitMs: Long,
    val blocked: Boolean = false,
    val blockReason: String? = null,
)

/**
 * Pure JVM-testable state machine for the default-display anti-self-tap barrier (Astra P1 #5):
 * - Whenever the full-screen workbench [OverlayDialog] is interactive, immediately blocks display-0
 *   automation touch injection (`blocked = true, blockReason = "overlay_workbench_interactive"`).
 * - On TOUCH_DOWN (6) or TOUCH_MOVE (7), checks overlap with ALL active overlay windows
 *   (`RunControls.panel` AND `RemoteSessionBadgeOverlay`) expanded by 4dp margin.
 * - On first overlapping touch, invokes [onHide] synchronously and requires a `true` completion
 *   result; if the main thread blocks past the 250ms timeout (`onHide` returns `false`), returns
 *   `blocked = true, blockReason = "overlay_hide_timeout"` instead of blindly injecting over the window!
 * - Hide and delayed restore callbacks are strictly bound to host [generation], preventing stale
 *   restore tasks from mutating a newly switched host.
 */
internal class AntiSelfTapBarrier(
    private val hideWaitMs: Long = 90L,
    private val restoreDelayMs: Long = 100L,
    private val onHide: (generation: Long) -> Boolean,
    private val onSleep: (Long) -> Unit,
    private val onScheduleRestore: (Long, () -> Unit) -> Unit,
    private val onCancelScheduledRestore: () -> Unit,
    private val onRestore: (generation: Long) -> Unit,
) {
    private val lock = Any()
    @Volatile var isHiddenForTouch: Boolean = false
        private set
    @Volatile var generation: Long = 0L
        private set

    fun beforeTouch(
        method: Int,
        x: Int,
        y: Int,
        bounds: OverlayBounds?,
        marginPx: Int,
        workbenchInteractive: Boolean = false,
    ): AntiSelfTapDecision = beforeTouch(
        method = method,
        x = x,
        y = y,
        overlayRegions = listOfNotNull(bounds),
        marginPx = marginPx,
        workbenchInteractive = workbenchInteractive,
    )

    fun beforeTouch(
        method: Int,
        x: Int,
        y: Int,
        overlayRegions: List<OverlayBounds>,
        marginPx: Int,
        workbenchInteractive: Boolean = false,
    ): AntiSelfTapDecision {
        // Hard block display-0 input whenever the full-screen interactive workbench dialog is open.
        if (workbenchInteractive) {
            return AntiSelfTapDecision(
                overlapped = true,
                triggeredHide = false,
                waitMs = 0L,
                blocked = true,
                blockReason = REASON_WORKBENCH_INTERACTIVE,
            )
        }
        if (method != 6 && method != 7) {
            return AntiSelfTapDecision(overlapped = false, triggeredHide = false, waitMs = 0L)
        }
        val hideGeneration: Long
        val overlapped: Boolean
        synchronized(lock) {
            onCancelScheduledRestore()
            overlapped = overlayRegions.any { it.containsWithMargin(x, y, marginPx) }
            if (isHiddenForTouch) {
                return AntiSelfTapDecision(overlapped = overlapped, triggeredHide = false, waitMs = 0L)
            }
            if (!overlapped) {
                return AntiSelfTapDecision(overlapped = false, triggeredHide = false, waitMs = 0L)
            }
            hideGeneration = generation
        }

        val hideSucceeded = runCatching { onHide(hideGeneration) }.getOrDefault(false)
        if (!hideSucceeded) {
            return AntiSelfTapDecision(
                overlapped = true,
                triggeredHide = true,
                waitMs = 0L,
                blocked = true,
                blockReason = REASON_HIDE_TIMEOUT,
            )
        }
        synchronized(lock) {
            if (generation != hideGeneration) {
                return AntiSelfTapDecision(
                    overlapped = true,
                    triggeredHide = true,
                    waitMs = 0L,
                    blocked = true,
                    blockReason = REASON_HOST_CHANGED,
                )
            }
            isHiddenForTouch = true
        }
        if (hideWaitMs > 0L) {
            onSleep(hideWaitMs)
        }
        return AntiSelfTapDecision(overlapped = true, triggeredHide = true, waitMs = hideWaitMs, blocked = false)
    }

    fun onContactsUpdated(activeContacts: Int) {
        synchronized(lock) {
            onCancelScheduledRestore()
            if (activeContacts <= 0 && isHiddenForTouch) {
                val expectedGeneration = generation
                onScheduleRestore(restoreDelayMs) {
                    val shouldRestore = synchronized(lock) {
                        if (isHiddenForTouch && generation == expectedGeneration) {
                            isHiddenForTouch = false
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldRestore) {
                        onRestore(expectedGeneration)
                    }
                }
            }
        }
    }

    fun onTouchesCancelled() = onContactsUpdated(0)

    /** Bumps [generation] so any in-flight hide or scheduled restore for an older host becomes a no-op. */
    fun reset(nextGeneration: Long? = null) {
        synchronized(lock) {
            onCancelScheduledRestore()
            isHiddenForTouch = false
            generation = nextGeneration ?: (generation + 1L)
        }
    }

    companion object {
        const val HIDE_SYNC_TIMEOUT_MS = 250L
        const val REASON_WORKBENCH_INTERACTIVE = "overlay_workbench_interactive"
        const val REASON_HIDE_TIMEOUT = "overlay_hide_timeout"
        const val REASON_HOST_CHANGED = "overlay_host_changed"

        /**
         * Pure JVM-testable synchronous hide executor honoring strict [timeoutMs].
         * Returns `false` if posting fails or the main thread stays blocked past [timeoutMs].
         */
        fun hideSynchronouslyWithTimeout(
            timeoutMs: Long = HIDE_SYNC_TIMEOUT_MS,
            isMainThread: Boolean,
            postToMain: (Runnable) -> Boolean,
            hideAction: () -> Boolean,
        ): Boolean {
            if (isMainThread) {
                return runCatching { hideAction() }.getOrDefault(false)
            }
            val latch = CountDownLatch(1)
            val succeeded = AtomicBoolean(false)
            val posted = postToMain(
                Runnable {
                    try {
                        succeeded.set(runCatching { hideAction() }.getOrDefault(false))
                    } finally {
                        latch.countDown()
                    }
                },
            )
            if (!posted) return false
            val completedInTime = runCatching { latch.await(timeoutMs, TimeUnit.MILLISECONDS) }.getOrDefault(false)
            return completedInTime && succeeded.get()
        }
    }
}
