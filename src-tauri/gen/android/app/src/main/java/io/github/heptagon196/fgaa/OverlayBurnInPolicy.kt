package io.github.heptagon196.fgaa

import android.content.Context
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

/** User-configurable OLED burn-in protection settings for Android floating controls. */
internal data class OverlayBurnInSettings(
    val enabled: Boolean = true,
    val edgeTuck: Boolean = true,
)

/** Active visual presentation mode of [RunControls]. */
internal enum class OverlayBurnInPillMode {
    IDLE,
    RUNNING,
    PIPELINE_STOP,
    DETECTING,
    PAUSED,
}

/** Screen edge onto which a resting floating pill is partially tucked. */
internal enum class OverlayEdgeSide {
    NONE,
    LEFT,
    RIGHT,
}

/** Resolved visual & window-placement state produced by [OverlayBurnInPolicy]. */
internal data class OverlayBurnInLayout(
    val alpha: Float,
    val windowX: Int,
    val windowY: Int,
    val contentTranslationX: Float,
    val tuckedSide: OverlayEdgeSide,
    val dimmed: Boolean,
)

/**
 * Pure JVM-testable OLED anti-burn-in policy for Android floating controls:
 * 1. Auto-dims resting idle/running/pipeline pills after [IDLE_DIM_DELAY_MS] (4s) without touch,
 *    instantly waking to full brightness on touch, drag, detection, or paused expansion.
 * 2. Periodically shifts pill/badge coordinates every [PIXEL_SHIFT_INTERVAL_MS] (60s) without
 *    mutating saved resting coordinates.
 * 3. Optionally tucks resting pills flush against the nearest left/right screen edge and slides
 *    the pill visual slightly off-edge while keeping a full >= 44dp touch target and accurate
 *    visible bounds for [AntiSelfTapBarrier].
 */
internal object OverlayBurnInPolicy {
    const val IDLE_DIM_DELAY_MS: Long = 4_000L
    const val PIXEL_SHIFT_INTERVAL_MS: Long = 60_000L
    const val ALPHA_ANIM_DIM_MS: Long = 260L
    const val ALPHA_ANIM_WAKE_MS: Long = 90L

    const val ALPHA_ACTIVE: Float = 1.0f
    const val ALPHA_RUNNING_ACTIVE: Float = 0.92f
    const val ALPHA_PAUSE_PENDING: Float = 0.50f
    const val ALPHA_IDLE_DIMMED: Float = 0.42f
    const val ALPHA_RUNNING_DIMMED: Float = 0.28f
    const val ALPHA_PIPELINE_DIMMED: Float = 0.32f
    const val ALPHA_BADGE_DIMMED: Float = 0.35f

    const val TUCK_FRACTION: Float = 0.36f
    const val MAX_TUCK_DP: Int = 20

    // 8-step 2D pixel-shift orbit (±4dp) when resting free-floating (edgeTuck == false).
    internal val FREE_SHIFT_DP: List<Pair<Int, Int>> = listOf(
        0 to 0,
        3 to 2,
        4 to -2,
        1 to -4,
        -3 to -3,
        -4 to 1,
        -2 to 4,
        2 to 4,
    )

    // 8-step vertical sweep (±6dp) along the tucked screen edge (keeps X flush with screen border).
    internal val EDGE_SHIFT_Y_DP: List<Int> = listOf(0, 3, 6, 3, 0, -3, -6, -3)

    fun supportsBurnInMitigation(mode: OverlayBurnInPillMode): Boolean = when (mode) {
        OverlayBurnInPillMode.IDLE,
        OverlayBurnInPillMode.RUNNING,
        OverlayBurnInPillMode.PIPELINE_STOP,
        -> true
        OverlayBurnInPillMode.DETECTING,
        OverlayBurnInPillMode.PAUSED,
        -> false
    }

    fun nearestEdgeSide(
        restingX: Int,
        viewWidth: Int,
        screenWidth: Int,
    ): OverlayEdgeSide {
        if (screenWidth <= 0 || viewWidth <= 0 || screenWidth <= viewWidth) {
            return OverlayEdgeSide.NONE
        }
        val clampedX = OverlayPositionPolicy.clampX(restingX, viewWidth, screenWidth)
        val centerX = clampedX + viewWidth / 2
        return if (centerX <= screenWidth / 2) OverlayEdgeSide.LEFT else OverlayEdgeSide.RIGHT
    }

    fun computePillLayout(
        settings: OverlayBurnInSettings,
        mode: OverlayBurnInPillMode,
        dimmed: Boolean,
        pausePending: Boolean,
        shiftStep: Int,
        restingX: Int,
        restingY: Int,
        viewWidth: Int,
        viewHeight: Int,
        screenWidth: Int,
        screenHeight: Int,
        density: Float,
    ): OverlayBurnInLayout {
        val safeDensity = density.coerceAtLeast(0.5f)
        val baseX = OverlayPositionPolicy.clampX(restingX, viewWidth, screenWidth)
        val baseY = OverlayPositionPolicy.clampY(restingY, viewHeight, screenHeight)

        val mitigate = settings.enabled && dimmed && supportsBurnInMitigation(mode)
        if (!mitigate) {
            val activeAlpha = when {
                pausePending -> ALPHA_PAUSE_PENDING
                mode == OverlayBurnInPillMode.RUNNING -> ALPHA_RUNNING_ACTIVE
                else -> ALPHA_ACTIVE
            }
            return OverlayBurnInLayout(
                alpha = activeAlpha,
                windowX = baseX,
                windowY = baseY,
                contentTranslationX = 0f,
                tuckedSide = OverlayEdgeSide.NONE,
                dimmed = false,
            )
        }

        val dimmedAlpha = when {
            pausePending -> ALPHA_PAUSE_PENDING
            mode == OverlayBurnInPillMode.IDLE -> ALPHA_IDLE_DIMMED
            mode == OverlayBurnInPillMode.RUNNING -> ALPHA_RUNNING_DIMMED
            else -> ALPHA_PIPELINE_DIMMED
        }

        val side = if (settings.edgeTuck) {
            nearestEdgeSide(baseX, viewWidth, screenWidth)
        } else {
            OverlayEdgeSide.NONE
        }

        if (side != OverlayEdgeSide.NONE) {
            val maxTuckPx = (MAX_TUCK_DP * safeDensity).roundToInt().coerceAtLeast(1)
            val rawTuckPx = (viewWidth * TUCK_FRACTION).roundToInt()
            val tuckPx = rawTuckPx.coerceAtMost(maxTuckPx).coerceIn(0, (viewWidth / 2).coerceAtLeast(0))
            val dyDp = EDGE_SHIFT_Y_DP[Math.floorMod(shiftStep, EDGE_SHIFT_Y_DP.size)]
            val dyPx = (dyDp * safeDensity).roundToInt()
            val edgeX = if (side == OverlayEdgeSide.LEFT) {
                0
            } else {
                (screenWidth - viewWidth).coerceAtLeast(0)
            }
            val shiftedY = OverlayPositionPolicy.clampY(baseY + dyPx, viewHeight, screenHeight)
            val translationX = if (side == OverlayEdgeSide.LEFT) -tuckPx.toFloat() else tuckPx.toFloat()
            return OverlayBurnInLayout(
                alpha = dimmedAlpha,
                windowX = edgeX,
                windowY = shiftedY,
                contentTranslationX = translationX,
                tuckedSide = side,
                dimmed = true,
            )
        }

        val (dxDp, dyDp) = FREE_SHIFT_DP[Math.floorMod(shiftStep, FREE_SHIFT_DP.size)]
        val shiftedX = OverlayPositionPolicy.clampX(
            baseX + (dxDp * safeDensity).roundToInt(),
            viewWidth,
            screenWidth,
        )
        val shiftedY = OverlayPositionPolicy.clampY(
            baseY + (dyDp * safeDensity).roundToInt(),
            viewHeight,
            screenHeight,
        )
        return OverlayBurnInLayout(
            alpha = dimmedAlpha,
            windowX = shiftedX,
            windowY = shiftedY,
            contentTranslationX = 0f,
            tuckedSide = OverlayEdgeSide.NONE,
            dimmed = true,
        )
    }

    /**
     * Computes visible screen bounds after accounting for edge-tuck [contentTranslationX], so
     * [AntiSelfTapBarrier] protects 100% of visible pixels without triggering false hides on
     * tucked-off screen portions.
     */
    fun computeVisibleBounds(
        windowLeft: Int,
        windowTop: Int,
        width: Int,
        height: Int,
        contentTranslationX: Float,
        screenWidth: Int,
        screenHeight: Int,
    ): OverlayBounds {
        val tx = contentTranslationX.roundToInt()
        val rawLeft = windowLeft + tx
        val rawRight = rawLeft + width.coerceAtLeast(0)
        val rawTop = windowTop
        val rawBottom = rawTop + height.coerceAtLeast(0)
        val maxW = if (screenWidth > 0) screenWidth else rawRight
        val maxH = if (screenHeight > 0) screenHeight else rawBottom
        val left = rawLeft.coerceIn(0, maxW)
        val right = rawRight.coerceIn(left, maxW)
        val top = rawTop.coerceIn(0, maxH)
        val bottom = rawBottom.coerceIn(top, maxH)
        return OverlayBounds(left = left, top = top, right = right, bottom = bottom)
    }

    fun computeBadgeLayout(
        settings: OverlayBurnInSettings,
        dimmed: Boolean,
        shiftStep: Int,
        baseX: Int,
        baseY: Int,
        viewWidth: Int,
        viewHeight: Int,
        screenWidth: Int,
        screenHeight: Int,
        density: Float,
    ): OverlayBurnInLayout {
        val safeDensity = density.coerceAtLeast(0.5f)
        val clampedX = OverlayPositionPolicy.clampX(baseX, viewWidth, screenWidth)
        val clampedY = OverlayPositionPolicy.clampY(baseY, viewHeight, screenHeight)
        if (!settings.enabled || !dimmed) {
            return OverlayBurnInLayout(
                alpha = ALPHA_ACTIVE,
                windowX = clampedX,
                windowY = clampedY,
                contentTranslationX = 0f,
                tuckedSide = OverlayEdgeSide.NONE,
                dimmed = false,
            )
        }
        val (dxDp, dyDp) = FREE_SHIFT_DP[Math.floorMod(shiftStep, FREE_SHIFT_DP.size)]
        val shiftedX = OverlayPositionPolicy.clampX(
            clampedX + (dxDp * safeDensity).roundToInt(),
            viewWidth,
            screenWidth,
        )
        val shiftedY = OverlayPositionPolicy.clampY(
            clampedY + (dyDp * safeDensity).roundToInt(),
            viewHeight,
            screenHeight,
        )
        return OverlayBurnInLayout(
            alpha = ALPHA_BADGE_DIMMED,
            windowX = shiftedX,
            windowY = shiftedY,
            contentTranslationX = 0f,
            tuckedSide = OverlayEdgeSide.NONE,
            dimmed = true,
        )
    }
}

/**
 * SharedPreferences-backed store for [OverlayBurnInSettings], default ON for OLED safety even
 * on cold starts before WebView mounts.
 */
internal object OverlayBurnInPrefs {
    private const val PREFS_NAME = "run-controls"
    private const val KEY_ENABLED = "burn_in_protection_enabled"
    private const val KEY_EDGE_TUCK = "burn_in_edge_tuck_enabled"

    private val lock = Any()
    private val versionCounter = AtomicLong(0L)
    @Volatile private var cached: OverlayBurnInSettings? = null

    fun version(): Long = versionCounter.get()

    fun current(context: Context): OverlayBurnInSettings {
        cached?.let { return it }
        return synchronized(lock) {
            cached?.let { return@synchronized it }
            val loaded = runCatching {
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                OverlayBurnInSettings(
                    enabled = prefs.getBoolean(KEY_ENABLED, true),
                    edgeTuck = prefs.getBoolean(KEY_EDGE_TUCK, true),
                )
            }.getOrDefault(OverlayBurnInSettings())
            cached = loaded
            loaded
        }
    }

    fun update(
        context: Context,
        enabled: Boolean? = null,
        edgeTuck: Boolean? = null,
    ): OverlayBurnInSettings {
        val next = synchronized(lock) {
            val base = current(context)
            val updated = OverlayBurnInSettings(
                enabled = enabled ?: base.enabled,
                edgeTuck = edgeTuck ?: base.edgeTuck,
            )
            if (updated != base) {
                cached = updated
                versionCounter.incrementAndGet()
            }
            updated
        }
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_ENABLED, next.enabled)
                .putBoolean(KEY_EDGE_TUCK, next.edgeTuck)
                .apply()
        }
        return next
    }

    internal fun resetForTest() {
        synchronized(lock) {
            cached = null
        }
    }
}
