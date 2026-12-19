package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class TapTimingPolicyTest {
    @Test
    fun defaultModeIsBaselineAndPreservesExistingBehaviorUnmodified() {
        assertEquals(TapTimingMode.BASELINE, TapTimingPolicy.DEFAULT_MODE)
        for (focus in TapFocusState.values()) {
            for (conn in TapConnectionMode.values()) {
                val decision = TapTimingPolicy.resolve(
                    requestedDurationMs = 80L,
                    gestureKind = TapGestureKind.SHORT_TAP,
                    focusState = focus,
                    connectionMode = conn,
                )
                assertEquals(80L, decision.durationMs)
                assertFalse(decision.modified)
                assertEquals(TapTimingMode.BASELINE, decision.mode)
            }
        }
    }

    @Test
    fun neverModifiesLongPressDragSwipeOrCancelInAnyMode() {
        val nonShortGestures = listOf(
            TapGestureKind.LONG_PRESS to 500L,
            TapGestureKind.DRAG to 420L,
            TapGestureKind.SWIPE to 160L,
            TapGestureKind.CANCEL to 50L,
        )
        for (mode in TapTimingMode.values()) {
            for ((kind, duration) in nonShortGestures) {
                val decision = TapTimingPolicy.resolve(
                    requestedDurationMs = duration,
                    gestureKind = kind,
                    focusState = TapFocusState.FOCUS_REACQUIRE_NEEDED,
                    connectionMode = TapConnectionMode.VIRTUAL_COMPATIBLE,
                    mode = mode,
                    renderFps = 20.0,
                    captureFps = 15.0,
                )
                assertEquals("Mode $mode mutated $kind", duration, decision.durationMs)
                assertFalse("Mode $mode marked $kind modified", decision.modified)
            }
        }
    }

    @Test
    fun focusReacquireExtendExtendsOnlyWhenFocusUncertainOrReacquireNeeded() {
        val confirmed = TapTimingPolicy.resolve(
            requestedDurationMs = 100L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
            mode = TapTimingMode.FOCUS_REACQUIRE_EXTEND,
        )
        assertEquals(100L, confirmed.durationMs)
        assertFalse(confirmed.modified)

        for (uncertainFocus in listOf(
            TapFocusState.FOCUS_REACQUIRE_NEEDED,
            TapFocusState.UNKNOWN,
            TapFocusState.COMPATIBLE,
            TapFocusState.UNCONFIRMED,
        )) {
            val extended = TapTimingPolicy.resolve(
                requestedDurationMs = 100L,
                gestureKind = TapGestureKind.SHORT_TAP,
                focusState = uncertainFocus,
                connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
                mode = TapTimingMode.FOCUS_REACQUIRE_EXTEND,
            )
            assertEquals("Focus $uncertainFocus should extend to 200ms", 200L, extended.durationMs)
            assertTrue(extended.modified)
        }

        // Compatible virtual display must NEVER be treated as confirmed-focused even if caller passes CONFIRMED_FOCUSED.
        val compatCoerced = TapTimingPolicy.resolve(
            requestedDurationMs = 100L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            connectionMode = TapConnectionMode.VIRTUAL_COMPATIBLE,
            mode = TapTimingMode.FOCUS_REACQUIRE_EXTEND,
        )
        assertEquals(TapFocusState.COMPATIBLE, compatCoerced.effectiveFocusState)
        assertEquals(200L, compatCoerced.durationMs)
        assertTrue(compatCoerced.modified)
    }

    @Test
    fun fpsAwareShortTapDistinguishesRenderVsCaptureVsUnavailableFpsAndNeverAcceleratesUnknownFocus() {
        // Render FPS preferred over capture FPS when both measured (15fps -> 3 frames = 200ms).
        val renderPreferred = TapTimingPolicy.resolve(
            requestedDurationMs = 100L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
            mode = TapTimingMode.FPS_AWARE_SHORT_TAP,
            renderFps = 15.0,
            captureFps = 60.0,
        )
        assertEquals(FpsSource.RENDER_FPS, renderPreferred.fpsSource)
        assertEquals(200L, renderPreferred.durationMs)
        assertTrue(renderPreferred.modified)

        // Capture FPS used when render FPS is unavailable (20fps -> 3 frames = 150ms).
        val captureFallback = TapTimingPolicy.resolve(
            requestedDurationMs = 100L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
            mode = TapTimingMode.FPS_AWARE_SHORT_TAP,
            renderFps = null,
            captureFps = 20.0,
        )
        assertEquals(FpsSource.CAPTURE_FPS, captureFallback.fpsSource)
        assertEquals(150L, captureFallback.durationMs)

        // High FPS on CONFIRMED_FOCUSED can shorten down to fpsAwareMinPressMs (100ms),
        // but UNKNOWN / COMPATIBLE / UNCONFIRMED focus must NEVER shorten below requestedDurationMs (180ms)!
        val confirmedFast = TapTimingPolicy.resolve(
            requestedDurationMs = 180L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
            mode = TapTimingMode.FPS_AWARE_SHORT_TAP,
            renderFps = 60.0,
        )
        assertEquals(100L, confirmedFast.durationMs)

        for (uncertain in listOf(
            TapFocusState.UNKNOWN,
            TapFocusState.COMPATIBLE,
            TapFocusState.UNCONFIRMED,
        )) {
            val conservative = TapTimingPolicy.resolve(
                requestedDurationMs = 180L,
                gestureKind = TapGestureKind.SHORT_TAP,
                focusState = uncertain,
                connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
                mode = TapTimingMode.FPS_AWARE_SHORT_TAP,
                renderFps = 60.0,
            )
            assertEquals("Uncertain focus $uncertain must never be shortened", 180L, conservative.durationMs)
        }

        // Unavailable / invalid FPS falls back safely without NaN or shrinking.
        val unavailableUnknownFocus = TapTimingPolicy.resolve(
            requestedDurationMs = 100L,
            gestureKind = TapGestureKind.SHORT_TAP,
            focusState = TapFocusState.UNKNOWN,
            connectionMode = TapConnectionMode.NORMAL,
            mode = TapTimingMode.FPS_AWARE_SHORT_TAP,
            renderFps = Double.NaN,
            captureFps = 0.0,
        )
        assertEquals(FpsSource.UNAVAILABLE, unavailableUnknownFocus.fpsSource)
        assertNull(unavailableUnknownFocus.effectiveFps)
        assertEquals(200L, unavailableUnknownFocus.durationMs)
    }

    @Test
    fun gestureAndFocusResolutionClassifyEdgesCleanly() {
        assertEquals(TapGestureKind.SHORT_TAP, TapTimingPolicy.classifyGesture(100L, 4.0, cancelled = false))
        assertEquals(TapGestureKind.LONG_PRESS, TapTimingPolicy.classifyGesture(400L, 4.0, cancelled = false))
        assertEquals(TapGestureKind.SWIPE, TapTimingPolicy.classifyGesture(120L, 120.0, cancelled = false))
        assertEquals(TapGestureKind.DRAG, TapTimingPolicy.classifyGesture(450L, 120.0, cancelled = false))
        assertEquals(TapGestureKind.CANCEL, TapTimingPolicy.classifyGesture(50L, 0.0, cancelled = true))

        assertEquals(
            TapFocusState.CONFIRMED_FOCUSED,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_CONFIRMED, VirtualDisplayFocusMode.CONFIRMED),
        )
        assertEquals(
            TapFocusState.UNCONFIRMED,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_CONFIRMED, VirtualDisplayFocusMode.UNCONFIRMED),
        )
        assertEquals(
            TapFocusState.COMPATIBLE,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_COMPATIBLE, VirtualDisplayFocusMode.COMPATIBLE),
        )
        assertEquals(
            TapFocusState.FOCUS_REACQUIRE_NEEDED,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_COMPATIBLE, VirtualDisplayFocusMode.COMPATIBLE, mainScreenInteractedSinceLastTap = true),
        )
        // UNCONFIRMED / REQUESTED / null virtual focus modes must NOT be misclassified as COMPATIBLE.
        assertEquals(
            TapFocusState.UNCONFIRMED,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_COMPATIBLE, VirtualDisplayFocusMode.UNCONFIRMED),
        )
        assertEquals(
            TapFocusState.UNKNOWN,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_COMPATIBLE, VirtualDisplayFocusMode.REQUESTED),
        )
        assertEquals(
            TapFocusState.UNKNOWN,
            TapTimingPolicy.resolveFocusState(TapConnectionMode.VIRTUAL_COMPATIBLE, null),
        )
        assertEquals(
            TapConnectionMode.VIRTUAL_CONFIRMED,
            TapTimingPolicy.resolveConnectionMode(isVirtualDisplay = true, virtualFocusMode = VirtualDisplayFocusMode.CONFIRMED),
        )
        assertEquals(
            TapConnectionMode.VIRTUAL_COMPATIBLE,
            TapTimingPolicy.resolveConnectionMode(isVirtualDisplay = true, virtualFocusMode = VirtualDisplayFocusMode.UNCONFIRMED),
        )
        assertEquals(
            TapConnectionMode.NORMAL,
            TapTimingPolicy.resolveConnectionMode(isVirtualDisplay = false, virtualFocusMode = null),
        )
    }
}
