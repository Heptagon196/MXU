package io.github.heptagon196.fgaa

import kotlin.math.ceil
import kotlin.math.hypot

/** Opt-in tap timing strategy for Android Maa short-tap experiments. Defaults to BASELINE. */
enum class TapTimingMode {
    /** Default behavior: never modifies Maa/FGA tap press duration. */
    BASELINE,
    /** Extends short-tap duration ONLY when focus may need re-acquisition. */
    FOCUS_REACQUIRE_EXTEND,
    /** Computes short-tap duration from measured render/capture FPS with safe fallback. */
    FPS_AWARE_SHORT_TAP,
}

/** Input gesture category; only SHORT_TAP is eligible for opt-in timing experiments. */
enum class TapGestureKind {
    SHORT_TAP,
    LONG_PRESS,
    DRAG,
    SWIPE,
    CANCEL,
}

/** Focus certainty for Android input; unknown/compatible/unconfirmed are NEVER treated as confirmed-focused. */
enum class TapFocusState {
    CONFIRMED_FOCUSED,
    FOCUS_REACQUIRE_NEEDED,
    UNKNOWN,
    COMPATIBLE,
    UNCONFIRMED,
}

/** Active Android connection mode for telemetry comparison. */
enum class TapConnectionMode {
    NORMAL,
    VIRTUAL_CONFIRMED,
    VIRTUAL_COMPATIBLE,
}

/** Source of the FPS value used by FPS_AWARE_SHORT_TAP. */
enum class FpsSource {
    RENDER_FPS,
    CAPTURE_FPS,
    UNAVAILABLE,
}

/** Tunable bounds for opt-in tap timing experiments. */
data class TapTimingConfig(
    val reacquirePressMs: Long = 200L,
    val fpsAwareMinPressMs: Long = 100L,
    val fpsAwareMaxPressMs: Long = 260L,
    val fpsAwareTargetFrames: Double = 3.0,
    val unknownFpsFallbackPressMs: Long = 200L,
    val longPressThresholdMs: Long = 350L,
    val dragDistanceThresholdPx: Double = 24.0,
) {
    init {
        require(reacquirePressMs > 0L) { "reacquirePressMs must be positive" }
        require(fpsAwareMinPressMs > 0L && fpsAwareMaxPressMs >= fpsAwareMinPressMs) {
            "Invalid FPS-aware duration bounds"
        }
        require(fpsAwareTargetFrames > 0.0 && fpsAwareTargetFrames.isFinite()) {
            "fpsAwareTargetFrames must be finite and positive"
        }
        require(unknownFpsFallbackPressMs > 0L) { "unknownFpsFallbackPressMs must be positive" }
    }
}

/** Deterministic decision returned by [TapTimingPolicy.resolve]. */
data class TapTimingDecision(
    val durationMs: Long,
    val modified: Boolean,
    val mode: TapTimingMode,
    val effectiveFocusState: TapFocusState,
    val fpsSource: FpsSource,
    val effectiveFps: Double?,
    val reason: String,
)

/**
 * Pure M2 tap timing policy:
 * - Default mode is strictly [TapTimingMode.BASELINE] (no persistent user setting).
 * - Never alters explicit long-press, drag, swipe, or cancel gestures.
 * - Never accelerates/shortens when focus is UNKNOWN, COMPATIBLE, UNCONFIRMED, or FOCUS_REACQUIRE_NEEDED.
 * - Distinguishes render FPS vs capture FPS vs unavailable FPS cleanly.
 */
object TapTimingPolicy {
    val DEFAULT_MODE: TapTimingMode = TapTimingMode.BASELINE

    fun resolveConnectionMode(
        isVirtualDisplay: Boolean,
        virtualFocusMode: VirtualDisplayFocusMode?,
    ): TapConnectionMode = when {
        !isVirtualDisplay -> TapConnectionMode.NORMAL
        virtualFocusMode == VirtualDisplayFocusMode.CONFIRMED -> TapConnectionMode.VIRTUAL_CONFIRMED
        else -> TapConnectionMode.VIRTUAL_COMPATIBLE
    }

    fun resolveFocusState(
        connectionMode: TapConnectionMode,
        virtualFocusMode: VirtualDisplayFocusMode?,
        mainScreenInteractedSinceLastTap: Boolean = false,
    ): TapFocusState = when (connectionMode) {
        TapConnectionMode.NORMAL -> {
            if (mainScreenInteractedSinceLastTap) TapFocusState.FOCUS_REACQUIRE_NEEDED
            else TapFocusState.UNKNOWN
        }
        TapConnectionMode.VIRTUAL_COMPATIBLE -> {
            if (mainScreenInteractedSinceLastTap) {
                TapFocusState.FOCUS_REACQUIRE_NEEDED
            } else {
                when (virtualFocusMode) {
                    VirtualDisplayFocusMode.COMPATIBLE -> TapFocusState.COMPATIBLE
                    VirtualDisplayFocusMode.UNCONFIRMED -> TapFocusState.UNCONFIRMED
                    VirtualDisplayFocusMode.REQUESTED, null -> TapFocusState.UNKNOWN
                    VirtualDisplayFocusMode.CONFIRMED -> TapFocusState.COMPATIBLE
                }
            }
        }
        TapConnectionMode.VIRTUAL_CONFIRMED -> when (virtualFocusMode) {
            VirtualDisplayFocusMode.CONFIRMED -> TapFocusState.CONFIRMED_FOCUSED
            VirtualDisplayFocusMode.COMPATIBLE -> TapFocusState.COMPATIBLE
            VirtualDisplayFocusMode.UNCONFIRMED -> TapFocusState.UNCONFIRMED
            VirtualDisplayFocusMode.REQUESTED, null -> TapFocusState.UNKNOWN
        }
    }

    fun classifyGesture(
        downToUpDurationMs: Long,
        maxMoveDistancePx: Double,
        cancelled: Boolean,
        config: TapTimingConfig = TapTimingConfig(),
    ): TapGestureKind {
        if (cancelled) return TapGestureKind.CANCEL
        if (maxMoveDistancePx >= config.dragDistanceThresholdPx) {
            return if (downToUpDurationMs >= config.longPressThresholdMs) {
                TapGestureKind.DRAG
            } else {
                TapGestureKind.SWIPE
            }
        }
        if (downToUpDurationMs >= config.longPressThresholdMs) {
            return TapGestureKind.LONG_PRESS
        }
        return TapGestureKind.SHORT_TAP
    }

    fun distancePx(x0: Int, y0: Int, x1: Int, y1: Int): Double =
        hypot((x1 - x0).toDouble(), (y1 - y0).toDouble())

    private fun validFps(fps: Double?): Double? =
        fps?.takeIf { it.isFinite() && it > 0.0 }

    private fun effectiveFocus(connectionMode: TapConnectionMode, focusState: TapFocusState): TapFocusState {
        // Compatible virtual display can NEVER be treated as confirmed-focused for speedup.
        if (connectionMode == TapConnectionMode.VIRTUAL_COMPATIBLE &&
            focusState == TapFocusState.CONFIRMED_FOCUSED
        ) {
            return TapFocusState.COMPATIBLE
        }
        return focusState
    }

    fun resolve(
        requestedDurationMs: Long,
        gestureKind: TapGestureKind,
        focusState: TapFocusState,
        connectionMode: TapConnectionMode,
        mode: TapTimingMode = DEFAULT_MODE,
        renderFps: Double? = null,
        captureFps: Double? = null,
        config: TapTimingConfig = TapTimingConfig(),
    ): TapTimingDecision {
        val safeRequested = requestedDurationMs.coerceAtLeast(0L)
        val effFocus = effectiveFocus(connectionMode, focusState)
        val validRender = validFps(renderFps)
        val validCapture = validFps(captureFps)
        val (fpsSource, effFps) = when {
            validRender != null -> FpsSource.RENDER_FPS to validRender
            validCapture != null -> FpsSource.CAPTURE_FPS to validCapture
            else -> FpsSource.UNAVAILABLE to null
        }

        // Hard invariant 1: never modify explicit long-press, drag, swipe, or cancel.
        if (gestureKind != TapGestureKind.SHORT_TAP) {
            return TapTimingDecision(
                durationMs = safeRequested,
                modified = false,
                mode = mode,
                effectiveFocusState = effFocus,
                fpsSource = fpsSource,
                effectiveFps = effFps,
                reason = "non_short_tap_preserved:${gestureKind.name}",
            )
        }

        // Hard invariant 2: BASELINE keeps existing Maa/FGA behavior unmodified.
        if (mode == TapTimingMode.BASELINE) {
            return TapTimingDecision(
                durationMs = safeRequested,
                modified = false,
                mode = mode,
                effectiveFocusState = effFocus,
                fpsSource = fpsSource,
                effectiveFps = effFps,
                reason = "baseline_default",
            )
        }

        if (mode == TapTimingMode.FOCUS_REACQUIRE_EXTEND) {
            if (effFocus == TapFocusState.CONFIRMED_FOCUSED) {
                return TapTimingDecision(
                    durationMs = safeRequested,
                    modified = false,
                    mode = mode,
                    effectiveFocusState = effFocus,
                    fpsSource = fpsSource,
                    effectiveFps = effFps,
                    reason = "focus_confirmed_keep_baseline",
                )
            }
            val extended = maxOf(safeRequested, config.reacquirePressMs)
            return TapTimingDecision(
                durationMs = extended,
                modified = extended != safeRequested,
                mode = mode,
                effectiveFocusState = effFocus,
                fpsSource = fpsSource,
                effectiveFps = effFps,
                reason = "focus_reacquire_or_uncertain:${effFocus.name}",
            )
        }

        // mode == TapTimingMode.FPS_AWARE_SHORT_TAP
        if (effFps == null) {
            // FPS unavailable: fall back safely without ever accelerating unknown focus.
            val fallback = if (effFocus == TapFocusState.CONFIRMED_FOCUSED) {
                safeRequested
            } else {
                maxOf(safeRequested, config.unknownFpsFallbackPressMs)
            }
            return TapTimingDecision(
                durationMs = fallback,
                modified = fallback != safeRequested,
                mode = mode,
                effectiveFocusState = effFocus,
                fpsSource = FpsSource.UNAVAILABLE,
                effectiveFps = null,
                reason = "fps_unavailable_safe_fallback",
            )
        }

        val framePeriodMs = 1000.0 / effFps
        val fpsTargetMs = ceil(framePeriodMs * config.fpsAwareTargetFrames)
            .toLong()
            .coerceIn(config.fpsAwareMinPressMs, config.fpsAwareMaxPressMs)

        // Hard invariant 3: unknown / compatible / unconfirmed / reacquire focus must NEVER be shortened.
        val resolved = when (effFocus) {
            TapFocusState.CONFIRMED_FOCUSED -> fpsTargetMs
            TapFocusState.FOCUS_REACQUIRE_NEEDED -> maxOf(safeRequested, fpsTargetMs, config.reacquirePressMs)
            TapFocusState.UNKNOWN,
            TapFocusState.COMPATIBLE,
            TapFocusState.UNCONFIRMED,
            -> maxOf(safeRequested, fpsTargetMs)
        }

        return TapTimingDecision(
            durationMs = resolved,
            modified = resolved != safeRequested,
            mode = mode,
            effectiveFocusState = effFocus,
            fpsSource = fpsSource,
            effectiveFps = effFps,
            reason = if (effFocus == TapFocusState.CONFIRMED_FOCUSED) {
                "fps_aware_confirmed:${fpsSource.name}"
            } else {
                "fps_aware_conservative:${fpsSource.name}:${effFocus.name}"
            },
        )
    }
}
