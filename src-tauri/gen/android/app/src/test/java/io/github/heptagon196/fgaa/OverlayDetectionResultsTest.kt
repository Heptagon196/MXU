package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class OverlayDetectionResultsTest {
    @Test fun resultCanArriveBeforeLauncherReceivesTaskId() {
        val results = OverlayDetectionResults()
        results.put(42, "finished")
        assertEquals("finished", results.get(42))
        assertNull(results.get(41))
        assertEquals("finished", results.get(42))
    }
    @Test fun retentionIsBoundedAndDoesNotReturnAnotherTasksResult() {
        val results = OverlayDetectionResults()
        for (id in 1L..10L) results.put(id, "result-$id")
        assertNull(results.get(1))
        assertNull(results.get(2))
        for (id in 3L..10L) assertEquals("result-$id", results.get(id))
    }
}
