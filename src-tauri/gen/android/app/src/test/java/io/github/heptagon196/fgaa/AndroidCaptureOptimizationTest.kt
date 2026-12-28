package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class AndroidCaptureOptimizationTest {

    // -------------------------------------------------------------------------
    // C4: Recognition-Scaled Mirror Dimensions (<16:9 tablets, 20:9, >21:9, portrait)
    // -------------------------------------------------------------------------

    @Test
    fun recognitionCaptureScalingMatchesFgoGameAreaAndProducesEvenDimensionsWithoutUpscaling() {
        assertEquals(CaptureSize(1600, 720), CaptureScaling.recognitionCaptureSize(2400, 1080, fullResolution = false))
        assertEquals(CaptureSize(1280, 720), CaptureScaling.recognitionCaptureSize(1920, 1080, fullResolution = false))
        assertEquals(CaptureSize(1560, 720), CaptureScaling.recognitionCaptureSize(2340, 1080, fullResolution = false))
        assertEquals(CaptureSize(1866, 720), CaptureScaling.recognitionCaptureSize(2800, 1080, fullResolution = false))
        assertEquals(CaptureSize(1600, 720), CaptureScaling.recognitionCaptureSize(3200, 1440, fullResolution = false))

        // <16:9 tablets scale by width = 1280, NOT height = 720!
        assertEquals(CaptureSize(1280, 800), CaptureScaling.recognitionCaptureSize(2560, 1600, fullResolution = false))
        assertEquals(CaptureSize(1280, 960), CaptureScaling.recognitionCaptureSize(2048, 1536, fullResolution = false))

        // Already at 720p or smaller -> unchanged (never upscale).
        assertEquals(CaptureSize(1280, 720), CaptureScaling.recognitionCaptureSize(1280, 720, fullResolution = false))
        assertEquals(CaptureSize(1080, 2400), CaptureScaling.recognitionCaptureSize(1080, 2400, fullResolution = false))

        // Explicit opt-out returns full physical resolution.
        assertEquals(CaptureSize(2400, 1080), CaptureScaling.recognitionCaptureSize(2400, 1080, fullResolution = true))

        // Every downscaled capture output must have even width & height (H.264 MediaCodec requirement).
        val devices = listOf(
            2400 to 1080,
            2340 to 1080,
            2316 to 1080,
            2412 to 1080,
            2772 to 1240,
            2800 to 1080,
            3168 to 1440,
            2560 to 1600,
            2048 to 1536,
            2388 to 1668,
            1440 to 3200,
        )
        for ((w, h) in devices) {
            val scaled = CaptureScaling.recognitionCaptureSize(w, h, fullResolution = false)
            assertEquals("Even width required for ${w}x${h} -> $scaled", 0, scaled.width % 2)
            assertEquals("Even height required for ${w}x${h} -> $scaled", 0, scaled.height % 2)
            assertTrue("Must not upscale width for ${w}x${h}", scaled.width <= w)
            assertTrue("Must not upscale height for ${w}x${h}", scaled.height <= h)
        }
    }

    // -------------------------------------------------------------------------
    // C1: LazyImageGate + OrderedTeardownCoordinator Safety
    // -------------------------------------------------------------------------

    @Test
    fun lazyImageGateClosesReplacedImagesConvertsOnlyOnDemandAndBlocksTeardownRace() {
        val teardown = OrderedTeardownCoordinator(imageReleaseWaitTimeoutMs = 2000L)
        teardown.activate(1L)
        val gate = LazyImageGate<AutoCloseable>(teardown)

        val closedCount = AtomicInteger(0)
        val convertedIds = mutableListOf<Int>()
        class FakeImage(val id: Int) : AutoCloseable {
            private val closed = AtomicBoolean(false)
            override fun close() {
                if (closed.compareAndSet(false, true)) closedCount.incrementAndGet()
            }
        }

        // 30 compositor frames arrive; replaced images close immediately with ZERO conversions!
        repeat(30) { idx ->
            assertTrue(gate.offerRetained(1L) { FakeImage(idx) })
        }
        assertTrue(gate.hasPendingRetained)
        assertEquals(29, closedCount.get())
        assertTrue(convertedIds.isEmpty())

        // Single on-demand read converts ONLY frame #29 and closes it.
        val read = gate.acquireAndConvertOnDemand(
            expectedEpoch = 1L,
            acquire = { error("Should consume retained image before calling acquire") },
            convert = { img -> (img as FakeImage).id.also(convertedIds::add) },
        )
        assertEquals(29, read)
        assertEquals(listOf(29), convertedIds)
        assertEquals(30, closedCount.get())
        assertFalse(gate.hasPendingRetained)

        // Concurrent in-flight on-demand acquisition vs ordered teardown:
        // ImageReader.close() MUST NOT run until the in-flight acquisition finishes and closes its Image.
        val inConvert = CountDownLatch(1)
        val releaseConvert = CountDownLatch(1)
        val readerClosed = AtomicBoolean(false)
        val imageClosedBeforeReaderClose = AtomicBoolean(false)

        val readerThread = thread(isDaemon = true) {
            gate.acquireAndConvertOnDemand(
                expectedEpoch = 1L,
                acquire = {
                    assertFalse("Acquire must not run after ImageReader closed", readerClosed.get())
                    FakeImage(99)
                },
                convert = {
                    inConvert.countDown()
                    releaseConvert.await(2, TimeUnit.SECONDS)
                    assertFalse("ImageReader closed while Image was still in conversion!", readerClosed.get())
                    99
                },
            )
        }
        assertTrue(inConvert.await(2, TimeUnit.SECONDS))

        val teardownFinished = CountDownLatch(1)
        val teardownThread = thread(isDaemon = true) {
            val report = teardown.stopOrdered(
                onDetachListeners = { gate.closeRetained() },
                onCloseReaderAndDisplay = {
                    imageClosedBeforeReaderClose.set(closedCount.get() == 31)
                    readerClosed.set(true)
                },
            )
            assertTrue(report.drainedInFlightImages)
            assertEquals(0, report.remainingInFlightImages)
            teardownFinished.countDown()
        }

        // Teardown must stay blocked in Step 3 while conversion is still running.
        assertFalse(teardownFinished.await(80, TimeUnit.MILLISECONDS))
        assertFalse(readerClosed.get())
        // New offers/acquisitions during stopping are rejected immediately.
        assertFalse(gate.offerRetained(1L) { FakeImage(100) })

        releaseConvert.countDown()
        assertTrue(teardownFinished.await(2, TimeUnit.SECONDS))
        readerThread.join(2000)
        teardownThread.join(2000)
        assertTrue(readerClosed.get())
        assertTrue("In-flight image MUST be closed before ImageReader.close()", imageClosedBeforeReaderClose.get())
    }

    // -------------------------------------------------------------------------
    // C4/C6: Double-Buffer Pool, VirtualFrame Reuse, CapturePixels Parity & Strip Reuse
    // -------------------------------------------------------------------------

    @Test
    fun frameBufferPoolAlternatesTwoSlotsAndResetsOnGeometryChange() {
        val pool = FrameBufferPool(2)
        val a1 = pool.nextBuffer(12)
        val b1 = pool.nextBuffer(12)
        assertNotSame(a1, b1)
        assertSame(a1, pool.nextBuffer(12))
        assertSame(b1, pool.nextBuffer(12))

        // Excluding an active snapshot NEVER hands back the in-use buffer across repeated static-frame skips.
        repeat(5) {
            assertSame(b1, pool.nextBufferExcluding(12, inUse = a1))
        }
        assertSame(a1, pool.nextBufferExcluding(12, inUse = b1))

        // Geometry change (rotation) allocates cleanly for new size.
        val c1 = pool.nextBuffer(24)
        assertEquals(24, c1.size)
        assertNotSame(a1, c1)

        pool.clear()
        val d1 = pool.nextBuffer(24)
        assertNotSame(c1, d1)
    }

    @Test
    fun virtualFrameReadReusesClientBufferAndAllocatesFreshOnSizeChange() {
        val pixels = ByteArray(320 * 320 * 3) { (it * 7).toByte() }
        val encoded = ByteArrayOutputStream().apply {
            VirtualFrame(5L, 11L, 320, 320, pixels).write(this)
        }.toByteArray()

        val reusable = ByteArray(pixels.size)
        val parsed = VirtualFrame.read(ByteArrayInputStream(encoded), 5L, reusable)
        assertSame(reusable, parsed.bgr)
        assertArrayEquals(pixels, parsed.bgr)

        val wrongSize = ByteArray(16)
        val parsedFresh = VirtualFrame.read(ByteArrayInputStream(encoded), 5L, wrongSize)
        assertNotSame(wrongSize, parsedFresh.bgr)
        assertArrayEquals(pixels, parsedFresh.bgr)
    }

    @Test
    fun capturePixelsAppFastStripAndRawScreencapReuseMatchReferenceOutput() {
        val width = 8
        val height = 6
        val rowStride = width * 4 + 8
        val direct = ByteBuffer.allocateDirect(height * rowStride)
        for (y in 0 until height) {
            for (x in 0 until width) {
                val base = y * rowStride + x * 4
                direct.put(base, (x * 17 + y).toByte())
                direct.put(base + 1, (y * 29 + x).toByte())
                direct.put(base + 2, ((x + y) * 13).toByte())
                direct.put(base + 3, 0xFF.toByte())
            }
        }
        direct.rewind()

        val expected = CapturePixels.bgr(direct, width, height, rowStride, 4)
        val reuse = ByteArray(expected.size)
        val fast = CapturePixels.bgrAppFast(direct, width, height, rowStride, 4, reusable = reuse)
        assertSame(reuse, fast)
        assertArrayEquals(expected, fast)

        // Strip ARGB conversion matches full-array conversion pixel-for-pixel.
        val argb = IntArray(width * height) { i ->
            (0xFF shl 24) or ((i * 3 and 0xFF) shl 16) or ((i * 5 and 0xFF) shl 8) or (i * 7 and 0xFF)
        }
        val expectedFromArgb = CapturePixels.bgrFromArgb(argb, width, height)
        val chunkedOut = ByteArray(width * height * 3)
        val stripRows = 2
        val strip = IntArray(width * stripRows)
        var y = 0
        while (y < height) {
            val rows = (height - y).coerceAtMost(stripRows)
            System.arraycopy(argb, y * width, strip, 0, width * rows)
            CapturePixels.bgrFromArgbChunk(strip, width * rows, chunkedOut, y * width * 3)
            y += rows
        }
        assertArrayEquals(expectedFromArgb, chunkedOut)

        // parseRawScreencap reuses oversized raw buffer (using length) and spare BGR array.
        val rgba = ByteArray(2 * 2 * 4) { (it + 1).toByte() }
        val oversizedRaw = ByteArray(1024)
        ByteBuffer.wrap(oversizedRaw, 0, 16).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(2).putInt(2).putInt(1).putInt(0)
        System.arraycopy(rgba, 0, oversizedRaw, 16, rgba.size)
        val spareBgr = ByteArray(2 * 2 * 3)
        val parsed = CapturePixels.parseRawScreencap(oversizedRaw, 16 + rgba.size, spareBgr)
        assertSame(spareBgr, parsed.bgr)
        assertEquals(2, parsed.width)
        assertEquals(2, parsed.height)
    }

    @Test
    fun tierOrchestratorHandlesScaledTier1OemPhysicalTier2AndPhysicalTier3Cleanly() {
        val seenStarts = mutableListOf<String>()
        val t1 = object : DefaultDisplayTierDriver {
            override val tier = LocalShizukuCaptureTier.MIRROR_SURFACE
            override val isEventDriven = true
            override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
                seenStarts += "T1:${width}x${height}"
                throw SecurityException("ROM blocked mirror")
            }
            override fun captureFrame(expectedWidth: Int, expectedHeight: Int) = error("unreachable")
            override fun release() = Unit
        }
        val t2 = object : DefaultDisplayTierDriver {
            override val tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE
            override val isEventDriven = false
            override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
                seenStarts += "T2:${width}x${height}"
            }
            // Simulate OEM ROM ignoring setSize(1600, 720) and returning physical 2400x1080!
            override fun captureFrame(expectedWidth: Int, expectedHeight: Int) =
                GrabbedFrame(2400, 1080, ByteArray(2400 * 1080 * 3))
            override fun release() = Unit
        }
        val t3 = object : DefaultDisplayTierDriver {
            override val tier = LocalShizukuCaptureTier.SCREENCAP_RAW
            override val isEventDriven = false
            override val prefersPhysicalDimensions = true
            override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
                seenStarts += "T3:${width}x${height}"
            }
            override fun captureFrame(expectedWidth: Int, expectedHeight: Int) =
                GrabbedFrame(expectedWidth, expectedHeight, ByteArray(expectedWidth * expectedHeight * 3))
            override fun release() = Unit
        }

        val orchestrator = LocalCaptureTierOrchestrator(listOf(t1, t2, t3))
        val tier2Result = orchestrator.start(
            preferredTier = 0,
            captureWidth = 1600,
            captureHeight = 720,
            displayWidth = 2400,
            displayHeight = 1080,
            densityDpi = 420,
            rotation = 1,
        )
        assertEquals(LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE, tier2Result.tier)
        assertEquals(2400, tier2Result.firstFrame.width)
        assertEquals(1080, tier2Result.firstFrame.height)
        assertEquals(listOf("T1:1600x720", "T2:1600x720"), seenStarts)

        seenStarts.clear()
        val tier3Result = orchestrator.start(
            preferredTier = 3,
            captureWidth = 1600,
            captureHeight = 720,
            displayWidth = 2400,
            displayHeight = 1080,
            densityDpi = 420,
            rotation = 1,
        )
        assertEquals(LocalShizukuCaptureTier.SCREENCAP_RAW, tier3Result.tier)
        assertEquals(2400, tier3Result.firstFrame.width)
        assertEquals(1080, tier3Result.firstFrame.height)
        assertEquals(listOf("T3:2400x1080"), seenStarts)
    }

    // -------------------------------------------------------------------------
    // B4: MainActivity WebView Pause/Resume + RAM Cache Trim (NEVER pauseTimers)
    // -------------------------------------------------------------------------

    @Test
    fun mainActivityWebViewLifecycleDelaysPauseForVisibilityFlushResumesAndTrimsRamCache() {
        var pendingTask: Runnable? = null
        var scheduledDelay = -1L
        var pausedCalls = 0
        var resumedCalls = 0
        var cacheClears = 0

        val lifecycle = MainActivityWebViewLifecycle(
            flushDelayMs = 250L,
            scheduleDelayed = { delay, action ->
                scheduledDelay = delay
                pendingTask = action
            },
            cancelScheduled = { action ->
                if (pendingTask === action) pendingTask = null
            },
            pauseWebView = { pausedCalls++ },
            resumeWebView = { resumedCalls++ },
            clearWebViewRamCache = { cacheClears++ },
        )

        lifecycle.onForeground()
        assertFalse(lifecycle.isWebViewPaused)

        // Configuration change / finishing does NOT pause WebView.
        lifecycle.onStop(isChangingConfigurations = true, isFinishing = false)
        assertNull(pendingTask)
        assertEquals(0, pausedCalls)

        // Backgrounding schedules delayed pause (250ms for JS visibilitychange flush).
        lifecycle.onStop(isChangingConfigurations = false, isFinishing = false)
        assertEquals(250L, scheduledDelay)
        assertNotNull(pendingTask)
        assertEquals(0, pausedCalls)

        // Returning to foreground BEFORE flush delay cancels pending pause with zero churn.
        lifecycle.onForeground()
        assertNull(pendingTask)
        assertEquals(0, pausedCalls)
        assertEquals(0, resumedCalls)

        // Backgrounding and letting flush timer fire invokes onPause() once.
        lifecycle.onStop(isChangingConfigurations = false, isFinishing = false)
        pendingTask!!.run()
        assertTrue(lifecycle.isWebViewPaused)
        assertEquals(1, pausedCalls)

        // Returning to foreground calls onResume() once.
        lifecycle.onForeground()
        assertFalse(lifecycle.isWebViewPaused)
        assertEquals(1, resumedCalls)

        // Memory pressure: UI_HIDDEN (20) does NOT clear cache; BACKGROUND (40)+ and onLowMemory DO.
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(0, cacheClears)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE)
        lifecycle.onLowMemory()
        assertEquals(3, cacheClears)

        // Destroy cancels pending pause and blocks any further callbacks.
        lifecycle.onStop(isChangingConfigurations = false, isFinishing = false)
        val staleTask = pendingTask!!
        lifecycle.onDestroy()
        staleTask.run()
        assertEquals(1, pausedCalls)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE)
        assertEquals(3, cacheClears)
    }

    // -------------------------------------------------------------------------
    // C6: OverlayPipelinePollPolicy (Zero 500ms Polling During Battle / Hidden)
    // -------------------------------------------------------------------------

    @Test
    fun overlayPipelinePollPolicyStopsCompletelyDuringBattleOrHiddenAndPollsEventDrivenWhenVisibleIdle() {
        val policy = OverlayPipelinePollPolicy(
            activePipelineGuardMs = 2_000L,
            visibleIdleGuardMs = 5_000L,
            minEventGapMs = 400L,
        )

        // Hidden overlay -> zero polling.
        val hidden = policy.evaluate(
            nowMs = 1_000L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = false,
            bridgeRunning = false,
            detecting = false,
            hasPipelineTask = false,
        )
        assertFalse(hidden.pollNow)
        assertNull(hidden.nextGuardDelayMs)

        // Transition hidden -> visible idle -> single immediate event-driven poll + 5s slow guard.
        val becameVisible = policy.evaluate(
            nowMs = 1_100L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = false,
            detecting = false,
            hasPipelineTask = false,
        )
        assertTrue(becameVisible.pollNow)
        assertEquals(5_000L, becameVisible.nextGuardDelayMs)

        // Rapid follow-up refresh while already visible idle -> no redundant poll.
        val steadyRefresh = policy.evaluate(
            nowMs = 1_200L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = false,
            detecting = false,
            hasPipelineTask = false,
        )
        assertFalse(steadyRefresh.pollNow)
        assertEquals(5_000L, steadyRefresh.nextGuardDelayMs)

        // External pipeline task active while visible -> 2s slow guard.
        val externalPipeline = policy.evaluate(
            nowMs = 2_000L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = false,
            detecting = false,
            hasPipelineTask = true,
        )
        assertFalse(externalPipeline.pollNow)
        assertEquals(2_000L, externalPipeline.nextGuardDelayMs)

        // FGAA battle starts -> polling STOPS completely (0 JNI/JSON calls during farming!) and clears stale pipelineTask.
        val duringBattle = policy.evaluate(
            nowMs = 2_500L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = true,
            detecting = false,
            hasPipelineTask = true,
        )
        assertFalse(duringBattle.pollNow)
        assertNull(duringBattle.nextGuardDelayMs)
        assertTrue(duringBattle.clearStalePipeline)

        // Detecting -> polling STOPS completely.
        val duringDetect = policy.evaluate(
            nowMs = 3_000L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = false,
            detecting = true,
            hasPipelineTask = false,
        )
        assertFalse(duringDetect.pollNow)
        assertNull(duringDetect.nextGuardDelayMs)

        // Battle finishes -> returns to visible idle -> immediate event-driven check after debounce.
        val afterBattle = policy.evaluate(
            nowMs = 3_500L,
            destroyed = false,
            hostAlive = true,
            overlayVisible = true,
            bridgeRunning = false,
            detecting = false,
            hasPipelineTask = false,
        )
        assertTrue(afterBattle.pollNow)
        assertEquals(5_000L, afterBattle.nextGuardDelayMs)
    }
}
