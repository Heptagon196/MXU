package io.github.heptagon196.fgaa

import io.github.fgaa.host.BattleDevice.TouchPhase
import io.github.fgaa.host.CapturedFrame
import io.github.fgaa.host.DirectMatFrame
import io.github.fgaa.host.TaskEvents
import io.github.lib_automata.Size
import org.junit.Assert.*
import org.junit.Test
import org.opencv.core.Mat

class NativeBattleDeviceTest {
    private var owner = CaptureOwnerRecord(CaptureBackendKind.LOCAL_SHIZUKU, 17, 0)
    private var generation = 9L
    private val touches = mutableListOf<LocalTouchArgs>()
    private var frame = CapturedFrame.fromBgr(4, 3, ByteArray(36))
    private var failure = ""
    private val tasks = NativeTaskSupervisor()
    private val accepted = tasks.acceptTask("instance", 42L, "Battle", 4L).also {
        tasks.markRunning(it.runEpoch, phase = "running", stepSummary = "Battle")
    }
    private fun open(display: Long = 0) = checkNotNull(NativeBattleDevice.open(
        longArrayOf(17, 9, display, 4, 3), accepted.runEpoch, tasks::snapshot,
        enabled = true, currentOwner = { owner },
        authorized = { session, gen -> session == owner.session && gen == generation },
        read = { frame }, dispatch = { touches += it; failure },
    ))

    @Test fun externalControllersAndCompatibilityOptOutNeverOpenNativeIo() {
        assertNull(NativeBattleDevice.open(longArrayOf(), accepted.runEpoch, tasks::snapshot, true))
        assertNull(NativeBattleDevice.open(longArrayOf(17, 9, 0, 4, 3), accepted.runEpoch, tasks::snapshot, false))
    }

    @Test fun allNativeBackendsUseSamePinnedPhysicalFrameAndTouchIdentity() {
        for (kind in CaptureBackendKind.values().filterNot { it == CaptureBackendKind.NONE }) {
            val display = if (kind == CaptureBackendKind.VIRTUAL_SHIZUKU) 4 else 0
            owner = CaptureOwnerRecord(kind, 17, display)
            val device = open(display.toLong())
            assertSame(frame, device.capture())
            touches.clear()
            TouchPhase.values().forEach { device.touch(it, 2, 3, 1) }
            assertEquals(listOf(6, 7, 8), touches.map { it.method })
            for (args in touches) {
                assertTrue(args.requiresCapture)
                assertEquals(9L, args.inputGeneration)
                assertEquals(listOf(17, display, 4, 3, 2, 3, 1), listOf(args.captureSession, args.displayId,
                    args.width, args.height, args.contact, args.x, args.y))
            }
        }
    }

    @Test fun changedLeaseOrGeometryCannotCrossDisplays() {
        val device = open()
        assertThrows(IllegalStateException::class.java) { open(1) }
        assertThrows(IllegalArgumentException::class.java) { device.touch(TouchPhase.DOWN, 0, 4, 0) }
        frame = CapturedFrame.fromBgr(3, 4, ByteArray(36))
        assertThrows(IllegalStateException::class.java) { device.capture() }
        generation++
        assertThrows(IllegalStateException::class.java) { device.touch(TouchPhase.DOWN, 0, 1, 1) }
        generation--
        owner = owner.copy(backend = CaptureBackendKind.LOCAL_ACCESSIBILITY)
        assertThrows(IllegalStateException::class.java) { device.capture() }
        assertThrows(IllegalStateException::class.java) { device.touch(TouchPhase.UP, 0, 0, 0) }
        assertTrue(touches.isEmpty())
    }

    @Test fun enginePauseAcknowledgementsDriveNativeOverlayState() {
        val device = open()
        val acknowledgements = mutableListOf<Boolean>()
        val events = TaskEvents(42L) { event ->
            NativeTaskEventAdapter.applyEvent(tasks, accepted.runEpoch, event)
                .pausedState?.let(acknowledgements::add)
        }
        events.start("battle", "Battle")
        events.pauseState(true)
        assertEquals(SupervisedTaskState.PAUSED, tasks.snapshot().state)
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            device.touch(TouchPhase.DOWN, 0, 1, 1)
        }
        assertTrue(touches.isEmpty())
        events.stopAfterRun(true)
        assertEquals(SupervisedTaskState.PAUSED, tasks.snapshot().state)
        events.pauseState(false)
        assertEquals(SupervisedTaskState.RUNNING, tasks.snapshot().state)
        device.touch(TouchPhase.DOWN, 0, 1, 1)
        tasks.requestCancel()
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            device.touch(TouchPhase.MOVE, 0, 2, 1)
        }
        device.touch(TouchPhase.UP, 0, 1, 1)
        assertEquals(listOf(6, 8), touches.map { it.method })
        assertEquals(listOf(true, false), acknowledgements)
    }

    @Test fun guardedFailureIsPropagatedWithoutRetry() {
        val device = open()
        failure = "blocked"
        val error = assertThrows(IllegalStateException::class.java) { device.touch(TouchPhase.DOWN, 0, 2, 1) }
        assertEquals(failure, error.message)
        assertEquals(1, touches.size)
    }

    @Test fun returningToMaaRevokesOldRunnerEvenIfDisplayIsStillBound() {
        val old = open()
        tasks.completeTask(accepted.runEpoch, SupervisedTaskState.COMPLETED)
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            old.touch(TouchPhase.DOWN, 0, 1, 1)
        }
        val next = tasks.acceptTask("instance", 43L, "Battle", 5L)
        tasks.markRunning(next.runEpoch)
        assertThrows(IllegalStateException::class.java) { old.touch(TouchPhase.UP, 0, 1, 1) }
        assertTrue(touches.isEmpty())
    }

    @Test fun decouplesScaledCaptureSizeFromPhysicalDisplayTouchCoordinates() {
        owner = CaptureOwnerRecord(CaptureBackendKind.LOCAL_SHIZUKU, 17, 0)
        // 7-long battleIdentity: capture=1600x720 (720p mirror), physical display=2400x1080.
        val scaledFrame = CapturedFrame.fromBgr(1600, 720, ByteArray(1600 * 720 * 3))
        val device = checkNotNull(
            NativeBattleDevice.open(
                identity = longArrayOf(17, 9, 0, 1600, 720, 2400, 1080),
                runEpoch = accepted.runEpoch,
                task = tasks::snapshot,
                enabled = true,
                currentOwner = { owner },
                authorized = { session, gen -> session == owner.session && gen == generation },
                read = { scaledFrame },
                dispatch = { touches += it; failure },
            ),
        )
        // displaySize exposes physical display dimensions so FGA windowRegion & touch math stay 1:1 physical.
        assertEquals(Size(2400, 1080), device.displaySize)
        assertSame(scaledFrame, device.capture())

        // Touch coordinates beyond 1600x720 (up to 2399x1079) MUST be accepted and dispatched with physical 2400x1080!
        touches.clear()
        device.touch(TouchPhase.DOWN, 0, 2399, 1079)
        device.touch(TouchPhase.UP, 0, 2399, 1079)
        assertEquals(2, touches.size)
        for (args in touches) {
            assertEquals(2400, args.width)
            assertEquals(1080, args.height)
            assertEquals(2399, args.x)
            assertEquals(1079, args.y)
        }

        // Physical display bounds are still enforced strictly.
        assertThrows(IllegalArgumentException::class.java) { device.touch(TouchPhase.DOWN, 0, 2400, 500) }
        assertThrows(IllegalArgumentException::class.java) { device.touch(TouchPhase.DOWN, 0, 1000, 1080) }

        // NativeTaskReadiness accepts 7-long identities and rejects invalid physical dimensions.
        NativeTaskReadiness.check(
            identity = longArrayOf(17, 9, 0, 1600, 720, 2400, 1080),
            backend = CaptureBackendKind.LOCAL_SHIZUKU,
            accessibilityAvailable = false,
            localShizukuReady = true,
            virtualShizukuReady = false,
        )
        assertThrows(IllegalStateException::class.java) {
            NativeTaskReadiness.check(
                identity = longArrayOf(17, 9, 0, 1600, 720, 0, 1080),
                backend = CaptureBackendKind.LOCAL_SHIZUKU,
                accessibilityAvailable = false,
                localShizukuReady = true,
                virtualShizukuReady = false,
            )
        }
    }

    private class TrackedFakeMat : Mat() {
        var releaseCount = 0
        override fun release() {
            releaseCount++
        }
    }

    private fun allocateTrackedMat(): TrackedFakeMat {
        val unsafeClass = Class.forName("sun.misc.Unsafe")
        val theUnsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        val allocateInstance = unsafeClass.getMethod("allocateInstance", Class::class.java)
        return (allocateInstance.invoke(theUnsafe, TrackedFakeMat::class.java) as TrackedFakeMat).apply {
            releaseCount = 0
        }
    }

    @Test
    fun captureMatReturnsDirectGrayAndColorWithoutByteArrayCaptureAndReleasesOnValidationError() {
        owner = CaptureOwnerRecord(CaptureBackendKind.LOCAL_SHIZUKU, 17, 0)
        var byteArrayCaptures = 0
        var nextDirectFrame: ((Boolean) -> DirectMatFrame?) = { null }

        val device = checkNotNull(
            NativeBattleDevice.open(
                identity = longArrayOf(17, 9, 0, 1280, 720, 2400, 1080),
                runEpoch = accepted.runEpoch,
                task = tasks::snapshot,
                enabled = true,
                currentOwner = { owner },
                authorized = { session, gen -> session == owner.session && gen == generation },
                read = {
                    byteArrayCaptures++
                    CapturedFrame.fromBgr(1280, 720, ByteArray(1280 * 720 * 3))
                },
                readMat = { _, color -> nextDirectFrame(color) },
                dispatch = { touches += it; failure },
            ),
        )

        // 1. Grayscale & color direct-Mat calls NEVER invoke ByteArray capture().
        val grayMat = allocateTrackedMat()
        nextDirectFrame = { color ->
            assertFalse(color)
            DirectMatFrame(1280, 720, grayMat, isColor = false)
        }
        val grayResult = checkNotNull(device.captureMat(color = false))
        assertFalse(grayResult.isColor)
        assertSame(grayMat, grayResult.mat)
        assertEquals(0, byteArrayCaptures)
        grayResult.close()
        assertEquals(1, grayMat.releaseCount)

        val colorMat = allocateTrackedMat()
        nextDirectFrame = { color ->
            assertTrue(color)
            DirectMatFrame(1280, 720, colorMat, isColor = true)
        }
        val colorResult = checkNotNull(device.captureMat(color = true))
        assertTrue(colorResult.isColor)
        assertSame(colorMat, colorResult.mat)
        assertEquals(0, byteArrayCaptures)
        colorResult.close()
        assertEquals(1, colorMat.releaseCount)

        // 2. Returning null cleanly allows engine fallback to capture().
        nextDirectFrame = { null }
        assertNull(device.captureMat(color = false))
        assertEquals(0, byteArrayCaptures)

        // 3. Dimension mismatch MUST release Mat deterministically (zero leak!).
        val badDimMat = allocateTrackedMat()
        nextDirectFrame = { color -> DirectMatFrame(640, 360, badDimMat, isColor = color) }
        assertThrows(IllegalStateException::class.java) { device.captureMat(color = false) }
        assertEquals("Dimension mismatch must release DirectMatFrame", 1, badDimMat.releaseCount)

        // 4. Color mode mismatch MUST release Mat deterministically (zero leak!).
        val badColorMat = allocateTrackedMat()
        nextDirectFrame = { DirectMatFrame(1280, 720, badColorMat, isColor = true) }
        assertThrows(IllegalStateException::class.java) { device.captureMat(color = false) }
        assertEquals("Color mismatch must release DirectMatFrame", 1, badColorMat.releaseCount)

        // 5. Lease revoked mid-capture MUST release Mat deterministically (zero leak!).
        val revokedMat = allocateTrackedMat()
        nextDirectFrame = { color ->
            generation++ // Simulate revocation mid-read!
            DirectMatFrame(1280, 720, revokedMat, isColor = color)
        }
        assertThrows(IllegalStateException::class.java) { device.captureMat(color = false) }
        assertEquals("Post-capture lease revocation must release DirectMatFrame", 1, revokedMat.releaseCount)
    }
}
