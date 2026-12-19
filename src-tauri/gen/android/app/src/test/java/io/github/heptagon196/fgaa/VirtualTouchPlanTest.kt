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
}
