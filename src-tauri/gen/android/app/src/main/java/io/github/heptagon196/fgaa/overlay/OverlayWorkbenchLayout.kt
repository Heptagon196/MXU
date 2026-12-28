package io.github.heptagon196.fgaa.overlay

import kotlin.math.hypot
import kotlin.math.round

/** Safe-area & IME insets in physical pixels (systemBars + displayCutout + IME). */
internal data class OverlayWindowInsets(
    val leftPx: Int = 0,
    val topPx: Int = 0,
    val rightPx: Int = 0,
    val bottomPx: Int = 0,
    val imeBottomPx: Int = 0,
) {
    val effectiveBottomPx: Int get() = maxOf(bottomPx, imeBottomPx)
    val imeVisible: Boolean get() = imeBottomPx > 0
}

/** Pure JVM-testable responsive split-pane sizing & compact density metrics for [OverlayDialog]. */
internal data class OverlayWorkbenchDimensions(
    val isLandscape: Boolean,
    val cardWidthPx: Int,
    val cardHeightPx: Int,
    val leftPaneWidthPx: Int,
    val rightPaneWidthPx: Int,
    val compactDensity: Boolean = false,
    val availableWidthPx: Int = cardWidthPx,
    val availableHeightPx: Int = cardHeightPx,
)

/**
 * Pure JVM-testable backdrop tap recognizer protecting overlays from ghost/stray touches,
 * swipes, and multi-touch gestures (Astra P1 #15 & Section 4.2).
 */
internal class BackdropTapGuard(
    private val touchSlopPx: Float,
    private val graceMs: Long = OverlayWorkbenchLayout.BACKDROP_OPEN_GRACE_MS,
) {
    private var activePointerId: Int = -1
    private var downUptimeMs: Long = -1L
    private var downX: Float = 0f
    private var downY: Float = 0f
    private var invalidatedByMultiTouch: Boolean = false

    fun onDown(
        pointerId: Int,
        x: Float,
        y: Float,
        insideCard: Boolean,
        shownAtUptimeMs: Long,
        nowUptimeMs: Long,
        dismissAllowed: Boolean,
    ) {
        invalidatedByMultiTouch = false
        if (!insideCard &&
            dismissAllowed &&
            shownAtUptimeMs > 0L &&
            nowUptimeMs >= shownAtUptimeMs + graceMs
        ) {
            activePointerId = pointerId
            downUptimeMs = nowUptimeMs
            downX = x
            downY = y
        } else {
            reset()
        }
    }

    fun onPointerDown() {
        // Any secondary finger during a backdrop press immediately cancels dismissal.
        invalidatedByMultiTouch = true
        activePointerId = -1
        downUptimeMs = -1L
    }

    fun onMove(pointerId: Int, x: Float, y: Float) {
        if (pointerId != activePointerId || downUptimeMs < 0L) return
        if (hypot((x - downX).toDouble(), (y - downY).toDouble()) > touchSlopPx) {
            activePointerId = -1
            downUptimeMs = -1L
        }
    }

    fun onUp(
        pointerId: Int,
        x: Float,
        y: Float,
        insideCard: Boolean,
        shownAtUptimeMs: Long,
        nowUptimeMs: Long,
        dismissAllowed: Boolean,
    ): Boolean {
        val valid = !invalidatedByMultiTouch &&
            pointerId == activePointerId &&
            !insideCard &&
            dismissAllowed &&
            OverlayWorkbenchLayout.shouldDismissOnBackdropTap(shownAtUptimeMs, downUptimeMs, nowUptimeMs, graceMs) &&
            hypot((x - downX).toDouble(), (y - downY).toDouble()) <= touchSlopPx
        reset()
        return valid
    }

    fun onCancel() = reset()

    fun reset() {
        activePointerId = -1
        downUptimeMs = -1L
        invalidatedByMultiTouch = false
    }
}

internal object OverlayWorkbenchLayout {
    const val BACKDROP_OPEN_GRACE_MS = 350L
    const val DETECT_POLL_INTERVAL_MS = 60L
    const val DETECT_SOFT_TIMEOUT_MS = 1200L
    const val RESCAN_HIDE_SETTLE_MS = 120L
    const val COMPACT_HEIGHT_THRESHOLD_DP = 400f
    const val SEARCH_DEBOUNCE_MS = 100L

    fun compute(
        screenWidthPx: Int,
        screenHeightPx: Int,
        density: Float,
        insets: OverlayWindowInsets = OverlayWindowInsets(),
    ): OverlayWorkbenchDimensions {
        val d = density.coerceAtLeast(1f)
        fun dp(v: Int) = round(v * d).toInt()
        val safeW = (screenWidthPx - insets.leftPx - insets.rightPx).coerceAtLeast(dp(240).coerceAtMost(screenWidthPx.coerceAtLeast(1)))
        val safeH = (screenHeightPx - insets.topPx - insets.effectiveBottomPx).coerceAtLeast(dp(160).coerceAtMost(screenHeightPx.coerceAtLeast(1)))
        val isLandscape = screenWidthPx > screenHeightPx
        val availableHeightDp = safeH / d
        val compactDensity = availableHeightDp < COMPACT_HEIGHT_THRESHOLD_DP

        return if (isLandscape) {
            val edgeMargin = dp(if (compactDensity) 6 else 10)
            val maxUsableW = (safeW - edgeMargin * 2).coerceAtLeast(minOf(safeW, dp(280)))
            val maxUsableH = (safeH - edgeMargin * 2).coerceAtLeast(minOf(safeH, dp(160)))

            val targetW = round(safeW * 0.86f).toInt()
            val minLandscapeW = minOf(dp(540), maxUsableW)
            val maxLandscapeW = dp(740)
            val cardW = targetW.coerceIn(minLandscapeW, maxOf(minLandscapeW, maxLandscapeW))
                .coerceAtMost(maxUsableW)

            // Dynamically clamp height strictly inside IME + cutout safe area (Astra P1 #15).
            val heightRatio = if (insets.imeVisible) 0.96f else 0.88f
            val targetH = round(safeH * heightRatio).toInt()
            val desiredCap = dp(380)
            val cardH = minOf(targetH, desiredCap, maxUsableH)
                .coerceAtLeast(minOf(dp(180), maxUsableH))

            val leftRatio = if (compactDensity) 0.35f else 0.36f
            val leftW = round(cardW * leftRatio).toInt()
                .coerceIn(minOf(dp(172), cardW / 2), minOf(dp(270), (cardW * 0.44f).toInt()))
            val rightW = (cardW - leftW).coerceAtLeast(dp(220).coerceAtMost(cardW))

            OverlayWorkbenchDimensions(
                isLandscape = true,
                cardWidthPx = cardW,
                cardHeightPx = cardH,
                leftPaneWidthPx = leftW,
                rightPaneWidthPx = rightW,
                compactDensity = compactDensity,
                availableWidthPx = safeW,
                availableHeightPx = safeH,
            )
        } else {
            val edgeMargin = dp(8)
            val maxUsableW = (safeW - edgeMargin * 2).coerceAtLeast(minOf(safeW, dp(260)))
            val maxUsableH = (safeH - edgeMargin * 2).coerceAtLeast(minOf(safeH, dp(200)))
            val cardW = minOf(round(safeW * 0.92f).toInt(), dp(440), maxUsableW)
                .coerceAtLeast(minOf(dp(280), maxUsableW))
            val heightRatio = if (insets.imeVisible) 0.94f else 0.84f
            val cardH = minOf(round(safeH * heightRatio).toInt(), maxUsableH)
                .coerceAtLeast(minOf(dp(240), maxUsableH))

            OverlayWorkbenchDimensions(
                isLandscape = false,
                cardWidthPx = cardW,
                cardHeightPx = cardH,
                leftPaneWidthPx = cardW,
                rightPaneWidthPx = cardW,
                compactDensity = compactDensity,
                availableWidthPx = safeW,
                availableHeightPx = safeH,
            )
        }
    }

    /**
     * Prevents spurious auto-dismissal on Android 14–16 / HyperOS overlays by requiring both
     * a real ACTION_DOWN and ACTION_UP directly on the backdrop strictly AFTER the 350ms open grace.
     */
    fun shouldDismissOnBackdropTap(
        shownAtUptimeMs: Long,
        downUptimeMs: Long,
        upUptimeMs: Long,
        graceMs: Long = BACKDROP_OPEN_GRACE_MS,
    ): Boolean =
        shownAtUptimeMs > 0L &&
            downUptimeMs >= shownAtUptimeMs + graceMs &&
            upUptimeMs >= downUptimeMs
}
