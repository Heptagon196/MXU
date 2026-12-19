package io.github.heptagon196.fgaa

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.*
import org.junit.Test

class OrderedTeardownCoordinatorTest {
    @Test
    fun enforcesStrictOrderAndWaitsForInFlightImageBeforeClosingReaderAndDisplay() {
        val coordinator = OrderedTeardownCoordinator(imageReleaseWaitTimeoutMs = 2000L)
        coordinator.activate(generation = 1L)
        val steps = Collections.synchronizedList(mutableListOf<String>())
        val imageAcquired = CountDownLatch(1)
        val allowImageRelease = CountDownLatch(1)

        val worker = Thread {
            assertTrue(coordinator.tryEnterImageAcquisition(1L))
            imageAcquired.countDown()
            try {
                assertTrue(allowImageRelease.await(2, TimeUnit.SECONDS))
                steps.add("image_released")
            } finally {
                coordinator.exitImageAcquisition()
            }
        }
        worker.start()
        assertTrue(imageAcquired.await(2, TimeUnit.SECONDS))

        val report = coordinator.stopOrdered(
            onDisableInputAndFrames = {
                steps.add("disable_input_and_frames")
                // Immediately after stopping starts, new input and new frame acquisitions are rejected.
                assertFalse(coordinator.isAcceptingInput(1L))
                assertFalse(coordinator.tryEnterImageAcquisition(1L))
            },
            onDetachListeners = {
                steps.add("detach_listeners")
                // Release the in-flight image asynchronously after listener detachment so step 3 must wait.
                Thread {
                    Thread.sleep(50)
                    allowImageRelease.countDown()
                }.start()
            },
            onCloseReaderAndDisplay = {
                steps.add("close_reader_and_display")
            },
        )
        worker.join(2000)

        assertTrue(report.drainedInFlightImages)
        assertEquals(0, report.remainingInFlightImages)
        assertTrue(report.errors.isEmpty())
        assertEquals(TeardownPhase.STOPPED, coordinator.currentPhase())
        assertEquals(
            listOf(
                "disable_input_and_frames",
                "detach_listeners",
                "image_released",
                "close_reader_and_display",
            ),
            steps,
        )
    }

    @Test
    fun rapidStartStopAndConcurrentMigrationResetAllResourceCountersCleanly() {
        val coordinator = OrderedTeardownCoordinator(imageReleaseWaitTimeoutMs = 1000L)
        val activeContacts = AtomicInteger(0)
        val activeReaders = AtomicInteger(0)
        val wakeLockHeld = AtomicBoolean(false)
        val runningTaskRef = AtomicInteger(0)
        val migrationExecutedAfterStop = AtomicBoolean(false)

        for (gen in 1L..30L) {
            coordinator.activate(gen)
            activeContacts.set(2)
            activeReaders.set(1)
            wakeLockHeld.set(true)
            runningTaskRef.set(gen.toInt())

            val imageEntered = CountDownLatch(1)
            val imageWorker = Thread {
                if (coordinator.tryEnterImageAcquisition(gen)) {
                    imageEntered.countDown()
                    try {
                        Thread.sleep(5)
                    } finally {
                        coordinator.exitImageAcquisition()
                    }
                } else {
                    imageEntered.countDown()
                }
            }
            imageWorker.start()
            assertTrue(imageEntered.await(1, TimeUnit.SECONDS))

            val report = coordinator.stopOrdered(
                onDisableInputAndFrames = {
                    activeContacts.set(0)
                    runningTaskRef.set(0)
                },
                onDetachListeners = {
                    // Simulate a concurrent game migration checking whether this generation is still active.
                    if (coordinator.isAcceptingInput(gen)) {
                        migrationExecutedAfterStop.set(true)
                    }
                },
                onCloseReaderAndDisplay = {
                    activeReaders.set(0)
                    wakeLockHeld.set(false)
                },
            )
            imageWorker.join(1000)

            assertTrue("Cycle $gen failed to drain in-flight image", report.drainedInFlightImages)
            assertEquals(0, coordinator.inFlightImageCount())
            assertEquals(0, activeContacts.get())
            assertEquals(0, activeReaders.get())
            assertFalse(wakeLockHeld.get())
            assertEquals(0, runningTaskRef.get())
            assertFalse(coordinator.isAcceptingInput(gen))
            assertFalse(coordinator.isFramePublishAllowed(gen))
        }
        assertFalse(migrationExecutedAfterStop.get())
    }

    @Test
    fun boundedTimeoutPreventsHangWhenImageCallbackNeverReleases() {
        val coordinator = OrderedTeardownCoordinator(imageReleaseWaitTimeoutMs = 80L)
        coordinator.activate(1L)
        assertTrue(coordinator.tryEnterImageAcquisition(1L))
        var closed = false

        val report = coordinator.stopOrdered(
            onCloseReaderAndDisplay = { closed = true },
        )

        assertFalse(report.drainedInFlightImages)
        assertEquals(1, report.remainingInFlightImages)
        assertTrue(closed)
        // Clean up leaked test permit
        coordinator.exitImageAcquisition()
        assertEquals(0, coordinator.inFlightImageCount())
    }

    @Test
    fun captureOwnerTrackerPreventsVirtualCleanupFromFallingThroughToLocalDisplay() {
        CaptureOwnerTracker.recordOwner(0)
        assertFalse(CaptureOwnerTracker.isVirtualOwner())

        CaptureOwnerTracker.recordOwner(24)
        assertTrue(CaptureOwnerTracker.isVirtualOwner())

        CaptureOwnerTracker.recordOwner(0)
        assertFalse(CaptureOwnerTracker.isVirtualOwner())
    }
}
