package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class BattleFrameRequestsTest {
    private val requests = BattleFrameRequests(15)
    private var polls = 0

    private fun read() = requests.refresh({
        polls++
        requests.complete(requests.pending, true)
    })

    @Test fun animationWaitChecksStatusWithoutPullingPixelsAndPreviewStillWorks() {
        val cadence = LocalShizukuPreviewCadence()
        cadence.onInteraction(0)
        repeat(100) { tick ->
            val now = tick * 300L
            assertEquals(300L, cadence.pollIntervalMs(true, false, now, demandOnly = true))
            assertFalse(cadence.isHighCadence(true, false, now, demandOnly = true))
        }
        assertTrue(cadence.isHighCadence(true, false, 30_000, demandOnly = true, requested = true))
        assertTrue(cadence.isHighCadence(true, true, 30_000, demandOnly = true))
        cadence.setExternalWindow(30_000, 5_000)
        assertEquals(100L, cadence.pollIntervalMs(true, false, 30_100, demandOnly = true))
        assertTrue(cadence.isHighCadence(true, false, 30_100, demandOnly = true))
        cadence.setExternalWindow(30_200, 0)
        assertFalse(cadence.isHighCadence(true, false, 30_200, demandOnly = true))
        assertTrue(cadence.isHighCadence(true, false, 30_200, demandOnly = false))
    }

    @Test fun immediateSuccessiveObservationsEachRequireConfirmation() {
        repeat(6) { read() }
        assertEquals(6, polls)
        assertNull(requests.pending)
        assertTrue(requests.summary().contains("reads=6"))
    }

    @Test fun lateResultCannotSatisfyNextRequestOrReuseExpiredImage() {
        var late: BattleFrameRequests.Request? = null
        assertThrows(IllegalStateException::class.java) {
            requests.refresh({ late = requests.pending }, timeoutMs = 0)
        }
        assertNull(requests.pending)
        requests.refresh({
            val next = requests.pending
            requests.complete(late, true)
            assertSame(next, requests.pending)
            requests.complete(next, true)
        })
        assertThrows(IllegalStateException::class.java) {
            requests.refresh({ requests.complete(requests.pending, false) })
        }
        read()
        assertEquals(1, polls)
    }

    @Test fun stoppedSessionReleasesBlockedReaderAndNeverServesCachedPixels() {
        val wake = CountDownLatch(1)
        val reader = FutureTask {
            assertThrows(IllegalStateException::class.java) {
                requests.refresh({ wake.countDown() }, timeoutMs = 10_000)
            }
        }
        thread(isDaemon = true) { reader.run() }
        assertTrue(wake.await(2, TimeUnit.SECONDS))
        requests.close()
        reader.get(2, TimeUnit.SECONDS)
        assertNull(requests.pending)
        assertThrows(IllegalStateException::class.java) { read() }
    }

    @Test fun heartbeatAlreadyInFlightCannotConfirmNewObservation() {
        val earlier = requests.pending
        requests.refresh({
            requests.complete(earlier, true)
            assertNotNull(requests.pending)
            requests.complete(requests.pending, true)
        })
        assertNull(requests.pending)
    }
}
