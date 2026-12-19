package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class LocalTouchValidationTest {
    private fun args(method: Int = 6, contact: Int = 0) = LocalTouchArgs().apply {
        width = 1920; height = 1080; x = 100; y = 200; this.method = method; this.contact = contact
    }
    private fun validate(args: LocalTouchArgs, active: Map<Int, TouchPoint> = emptyMap()) =
        LocalTouchValidation.error(args, 1920, 1080, active, 2)

    @Test fun rejectsInvalidTransitionsWithoutChangingContacts() {
        val active = mapOf(0 to TouchPoint(100,200))
        assertNotNull(validate(args(6), active))
        assertNotNull(validate(args(7,1), active))
        assertNotNull(validate(args(8,1), active))
        assertNull(validate(args(7), active))
        assertNull(validate(args(8), active))
        assertEquals(mapOf(0 to TouchPoint(100,200)), active)
    }
    @Test fun acceptsIndependentContactsAndRejectsCapacityOverflow() {
        assertNull(validate(args()))
        assertNull(validate(args(6,1), mapOf(0 to TouchPoint(100,200))))
        assertNotNull(validate(args(6,2), mapOf(0 to TouchPoint(100,200), 1 to TouchPoint(300,400))))
    }
    @Test fun rejectsWrongDisplayDimensionsBoundsAndMethod() {
        for (request in listOf(args().apply { displayId = 1 }, args().apply { width = 1080 },
            args().apply { x = 1920 }, args().apply { y = -1 }, args(9), args(6,16))) {
            assertNotNull(validate(request))
        }
    }
}
