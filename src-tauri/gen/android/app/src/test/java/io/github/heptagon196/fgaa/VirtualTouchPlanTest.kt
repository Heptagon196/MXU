package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class VirtualTouchPlanTest {
    private fun args(method: Int, contact: Int = 0) = LocalTouchArgs().apply {
        displayId = 24; width = 1280; height = 720; x = 320; y = 240
        this.method = method; this.contact = contact
    }
    private fun plan(args: LocalTouchArgs, active: Map<Int, TouchPoint> = emptyMap()) =
        VirtualTouchPlan.create(args, 1280, 720, 24, active)

    @Test fun multiPointerUpIncludesLiftedPointerAndKeepsOtherContact() {
        val first = plan(args(6, 7))
        assertEquals(0, first.action)
        val second = plan(args(6, 2), first.next)
        assertEquals(5, second.action) // Contact 2 sorts before 7, so index 0.
        assertEquals(listOf(2, 7), second.points.keys.toList())
        val lifted = plan(args(8, 7), second.next)
        assertEquals(6 or (1 shl 8), lifted.action)
        assertEquals(listOf(2, 7), lifted.points.keys.toList())
        assertEquals(listOf(2), lifted.next.keys.toList())
        assertEquals(1, plan(args(8, 2), lifted.next).action)
    }
    @Test fun movementAndInvalidRequestsDoNotMutatePreviousState() {
        val active = mapOf(0 to TouchPoint(20, 30), 1 to TouchPoint(40, 50))
        val move = plan(args(7), active)
        assertEquals(2, move.action)
        assertEquals(TouchPoint(320, 240), move.next[0])
        assertEquals(TouchPoint(40, 50), move.next[1])
        for (bad in listOf(args(6), args(7, 2), args(8, 2), args(7).apply { x = 1280 },
            args(7).apply { width = 720 }, args(7).apply { displayId = 0 })) {
            assertThrows(IllegalArgumentException::class.java) { plan(bad, active) }
        }
        assertEquals(TouchPoint(20, 30), active[0])
    }
    @Test fun rejectsDefaultDisplayAndCapacityOverflow() {
        assertThrows(IllegalArgumentException::class.java) { VirtualTouchPlan.create(args(6),1280,720,0,emptyMap()) }
        val full = (0..9).associateWith { TouchPoint(20,30) }
        assertThrows(IllegalArgumentException::class.java) { plan(args(6,10), full) }
    }

    @Test fun cancelPlanBuildsActionCancelAndOrderedMultiPointerLiftFallback() {
        assertNull(VirtualTouchCancelPlan.build(emptyMap()))

        val multi = mapOf(7 to TouchPoint(70, 80), 2 to TouchPoint(10, 20), 4 to TouchPoint(30, 40))
        val cancelPlan = VirtualTouchCancelPlan.build(multi)!!

        assertEquals(VirtualTouchCancelPlan.ACTION_CANCEL, cancelPlan.primary.action)
        assertEquals(listOf(2, 4, 7), cancelPlan.primary.points.keys.toList())

        assertEquals(3, cancelPlan.fallbackLiftSteps.size)
        // Step 1: POINTER_UP index 2 (contact 7) with [2, 4, 7]
        assertEquals(VirtualTouchCancelPlan.ACTION_POINTER_UP or (2 shl 8), cancelPlan.fallbackLiftSteps[0].action)
        assertEquals(listOf(2, 4, 7), cancelPlan.fallbackLiftSteps[0].points.keys.toList())
        // Step 2: POINTER_UP index 1 (contact 4) with [2, 4]
        assertEquals(VirtualTouchCancelPlan.ACTION_POINTER_UP or (1 shl 8), cancelPlan.fallbackLiftSteps[1].action)
        assertEquals(listOf(2, 4), cancelPlan.fallbackLiftSteps[1].points.keys.toList())
        // Step 3: ACTION_UP (contact 2) with [2]
        assertEquals(VirtualTouchCancelPlan.ACTION_UP, cancelPlan.fallbackLiftSteps[2].action)
        assertEquals(listOf(2), cancelPlan.fallbackLiftSteps[2].points.keys.toList())
    }

    @Test fun cancelExecutorClampsMonotonicTimeAndDistinguishesVirtualVsDefaultDisplayRejection() {
        // Clamps backwards/stale clock values so eventTime >= max(downTime, lastEventTime).
        assertEquals(500L, VirtualTouchCancelExecutor.clampEventTime(downTimeMs = 500L, lastEventTimeMs = 400L, nowUptimeMs = 300L))
        assertEquals(520L, VirtualTouchCancelExecutor.clampEventTime(downTimeMs = 500L, lastEventTimeMs = 520L, nowUptimeMs = 510L))
        assertEquals(600L, VirtualTouchCancelExecutor.clampEventTime(downTimeMs = 500L, lastEventTimeMs = 520L, nowUptimeMs = 600L))

        // Empty contacts -> NO_ACTIVE_CONTACTS with zero injections.
        var calls = 0
        val empty = VirtualTouchCancelExecutor.execute(
            active = emptyMap(),
            allowDefaultDisplay = false,
            downTimeMs = 0L,
            lastEventTimeMs = 0L,
            clockMs = { 100L },
            injectStep = { _, _ -> calls++; true },
        )
        assertEquals(VirtualTouchCancelOutcome.NO_ACTIVE_CONTACTS, empty.outcome)
        assertEquals(0, calls)

        // Primary ACTION_CANCEL succeeds -> does not run fallback steps.
        val recordedTimes = mutableListOf<Long>()
        val ok = VirtualTouchCancelExecutor.execute(
            active = mapOf(0 to TouchPoint(10, 20)),
            allowDefaultDisplay = false,
            downTimeMs = 500L,
            lastEventTimeMs = 550L,
            clockMs = { 490L }, // stale clock clamped to 550L
            injectStep = { step, time ->
                recordedTimes.add(time)
                step.action == VirtualTouchCancelPlan.ACTION_CANCEL
            },
        )
        assertEquals(VirtualTouchCancelOutcome.CANCELLED, ok.outcome)
        assertFalse(ok.fault)
        assertEquals(listOf(550L), recordedTimes)

        // Independent virtual display (allowDefaultDisplay = false) still faults if both ACTION_CANCEL and ACTION_UP are rejected.
        val virtualRejected = VirtualTouchCancelExecutor.execute(
            active = mapOf(0 to TouchPoint(10, 20)),
            allowDefaultDisplay = false,
            downTimeMs = 500L,
            lastEventTimeMs = 550L,
            clockMs = { 560L },
            injectStep = { _, _ -> false },
        )
        assertEquals(VirtualTouchCancelOutcome.FAILED, virtualRejected.outcome)
        assertTrue(virtualRejected.fault)
        assertEquals("Android rejected virtual input", virtualRejected.failureMessage)
    }
}
