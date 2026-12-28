package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class OverlayBurnInPolicyTest {
    @Test
    fun dimsIdleRunningAndPipelinePillsButNeverDimsDetectingOrPausedCapsule() {
        val settings = OverlayBurnInSettings(enabled = true, edgeTuck = false)

        val idle = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.IDLE,
            dimmed = true,
            pausePending = false,
            shiftStep = 0,
            restingX = 30,
            restingY = 200,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertTrue(idle.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_IDLE_DIMMED, idle.alpha, 0.001f)
        assertEquals(0f, idle.contentTranslationX, 0.001f)

        val running = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.RUNNING,
            dimmed = true,
            pausePending = false,
            shiftStep = 0,
            restingX = 30,
            restingY = 200,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertTrue(running.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_RUNNING_DIMMED, running.alpha, 0.001f)

        val detecting = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.DETECTING,
            dimmed = true,
            pausePending = false,
            shiftStep = 3,
            restingX = 30,
            restingY = 200,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertFalse(detecting.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_ACTIVE, detecting.alpha, 0.001f)
        assertEquals(30, detecting.windowX)
        assertEquals(200, detecting.windowY)

        val paused = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.PAUSED,
            dimmed = true,
            pausePending = false,
            shiftStep = 3,
            restingX = 30,
            restingY = 200,
            viewWidth = 420,
            viewHeight = 150,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertFalse(paused.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_ACTIVE, paused.alpha, 0.001f)
        assertEquals(0f, paused.contentTranslationX, 0.001f)
    }

    @Test
    fun disabledSettingKeepsFullBrightnessZeroShiftAndZeroTuck() {
        val disabled = OverlayBurnInSettings(enabled = false, edgeTuck = true)
        val layout = OverlayBurnInPolicy.computePillLayout(
            settings = disabled,
            mode = OverlayBurnInPillMode.IDLE,
            dimmed = true,
            pausePending = false,
            shiftStep = 5,
            restingX = 120,
            restingY = 300,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertFalse(layout.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_ACTIVE, layout.alpha, 0.001f)
        assertEquals(OverlayEdgeSide.NONE, layout.tuckedSide)
        assertEquals(0f, layout.contentTranslationX, 0.001f)
        assertEquals(120, layout.windowX)
        assertEquals(300, layout.windowY)
    }

    @Test
    fun edgeTuckSnapsToNearestLeftOrRightEdgeCapsTuckAndSweepsVertically() {
        val settings = OverlayBurnInSettings(enabled = true, edgeTuck = true)

        // Left half -> tucks flush to left edge with negative translationX and vertical pixel shift.
        val leftStep0 = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.IDLE,
            dimmed = true,
            pausePending = false,
            shiftStep = 0,
            restingX = 80,
            restingY = 500,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertEquals(OverlayEdgeSide.LEFT, leftStep0.tuckedSide)
        assertEquals(0, leftStep0.windowX)
        assertEquals(500, leftStep0.windowY)
        assertTrue("Expected negative translationX when tucked left", leftStep0.contentTranslationX < -30f)
        assertTrue("Expected tuck capped at <= 60px (20dp @ 3x)", leftStep0.contentTranslationX >= -60f)

        val leftStep2 = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.IDLE,
            dimmed = true,
            pausePending = false,
            shiftStep = 2,
            restingX = 80,
            restingY = 500,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertEquals(0, leftStep2.windowX)
        assertEquals(518, leftStep2.windowY) // +6dp * 3 = +18px

        // Right half with wide running counter pill -> tucks flush to right edge, capped at 20dp (60px).
        val rightWide = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.RUNNING,
            dimmed = true,
            pausePending = false,
            shiftStep = 6,
            restingX = 2200,
            restingY = 500,
            viewWidth = 260,
            viewHeight = 126,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertEquals(OverlayEdgeSide.RIGHT, rightWide.tuckedSide)
        assertEquals(2608 - 260, rightWide.windowX)
        assertEquals(482, rightWide.windowY) // -6dp * 3 = -18px
        assertEquals(60f, rightWide.contentTranslationX, 0.001f)
    }

    @Test
    fun freePixelShiftCycles2DAndStaysClampedWithinDisplayBounds() {
        val settings = OverlayBurnInSettings(enabled = true, edgeTuck = false)
        val seen = mutableSetOf<Pair<Int, Int>>()
        for (step in 0 until OverlayBurnInPolicy.FREE_SHIFT_DP.size) {
            val layout = OverlayBurnInPolicy.computePillLayout(
                settings = settings,
                mode = OverlayBurnInPillMode.RUNNING,
                dimmed = true,
                pausePending = false,
                shiftStep = step,
                restingX = 400,
                restingY = 500,
                viewWidth = 132,
                viewHeight = 132,
                screenWidth = 2608,
                screenHeight = 1200,
                density = 3f,
            )
            assertEquals(OverlayEdgeSide.NONE, layout.tuckedSide)
            assertEquals(0f, layout.contentTranslationX, 0.001f)
            assertTrue(layout.windowX in 0..(2608 - 132))
            assertTrue(layout.windowY in 0..(1200 - 132))
            seen.add(layout.windowX to layout.windowY)
        }
        assertTrue("Expected distinct 2D pixel shift positions", seen.size >= 6)

        // Clamping near top-left corner never produces negative coordinates.
        val corner = OverlayBurnInPolicy.computePillLayout(
            settings = settings,
            mode = OverlayBurnInPillMode.RUNNING,
            dimmed = true,
            pausePending = false,
            shiftStep = 4, // (-3dp, -3dp)
            restingX = 0,
            restingY = 0,
            viewWidth = 132,
            viewHeight = 132,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertEquals(0, corner.windowX)
        assertEquals(0, corner.windowY)
    }

    @Test
    fun visibleBoundsTracksTuckedPillAccuratelyForAntiSelfTapBarrier() {
        // Left tucked by -48px: only [0, 84] is visible on screen.
        val leftBounds = OverlayBurnInPolicy.computeVisibleBounds(
            windowLeft = 0,
            windowTop = 500,
            width = 132,
            height = 132,
            contentTranslationX = -48f,
            screenWidth = 2608,
            screenHeight = 1200,
        )
        assertEquals(OverlayBounds(0, 500, 84, 632), leftBounds)

        // Right tucked by +48px: only [2524, 2608] is visible on screen.
        val rightBounds = OverlayBurnInPolicy.computeVisibleBounds(
            windowLeft = 2476,
            windowTop = 500,
            width = 132,
            height = 132,
            contentTranslationX = 48f,
            screenWidth = 2608,
            screenHeight = 1200,
        )
        assertEquals(OverlayBounds(2524, 500, 2608, 632), rightBounds)
    }

    @Test
    fun remoteSessionBadgeDimsAndShiftsWhenEnabled() {
        val active = OverlayBurnInPolicy.computeBadgeLayout(
            settings = OverlayBurnInSettings(enabled = true, edgeTuck = true),
            dimmed = false,
            shiftStep = 2,
            baseX = 2200,
            baseY = 36,
            viewWidth = 360,
            viewHeight = 80,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertEquals(OverlayBurnInPolicy.ALPHA_ACTIVE, active.alpha, 0.001f)
        assertEquals(2200, active.windowX)
        assertEquals(36, active.windowY)

        val dimmed = OverlayBurnInPolicy.computeBadgeLayout(
            settings = OverlayBurnInSettings(enabled = true, edgeTuck = true),
            dimmed = true,
            shiftStep = 2, // (+4dp, -2dp) = (+12px, -6px)
            baseX = 2200,
            baseY = 36,
            viewWidth = 360,
            viewHeight = 80,
            screenWidth = 2608,
            screenHeight = 1200,
            density = 3f,
        )
        assertTrue(dimmed.dimmed)
        assertEquals(OverlayBurnInPolicy.ALPHA_BADGE_DIMMED, dimmed.alpha, 0.001f)
        assertEquals(2212, dimmed.windowX)
        assertEquals(30, dimmed.windowY)
    }
}
