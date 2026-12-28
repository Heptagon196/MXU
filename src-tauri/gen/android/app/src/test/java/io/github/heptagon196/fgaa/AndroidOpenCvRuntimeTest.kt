package io.github.heptagon196.fgaa

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class AndroidOpenCvRuntimeTest {

    @Test
    fun defaultThreadCapResolvesToTwo() {
        val previous = System.getProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS)
        try {
            System.clearProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS)
            assertEquals(2, AndroidOpenCvRuntime.DEFAULT_NUM_THREADS)
            assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads())
            assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads(null))
        } finally {
            if (previous == null) {
                System.clearProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS)
            } else {
                System.setProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, previous)
            }
        }
    }

    @Test
    fun syspropOverrideParsingAndBoundsClampingHandleEdgeCasesSafely() {
        // Valid values in [1..8]
        assertEquals(1, AndroidOpenCvRuntime.resolveConfiguredThreads("1"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("2"))
        assertEquals(4, AndroidOpenCvRuntime.resolveConfiguredThreads("4"))
        assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads("8"))
        assertEquals(3, AndroidOpenCvRuntime.resolveConfiguredThreads("  3\t\n"))

        // Huge values clamp cleanly to MAX_NUM_THREADS (8)
        assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads("9"))
        assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads("16"))
        assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads("999"))
        assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads(Int.MAX_VALUE.toString()))

        // Missing, blank, non-numeric, zero, negative, or overflowing values fall back to default (2)
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads(""))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("   "))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("0"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("-1"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("-128"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads(Int.MIN_VALUE.toString()))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("abc"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("2.5"))
        assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads("99999999999999999999"))

        // End-to-end System.getProperty lookup
        val previous = System.getProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS)
        try {
            System.setProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, "5")
            assertEquals(5, AndroidOpenCvRuntime.resolveConfiguredThreads())

            System.setProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, "64")
            assertEquals(8, AndroidOpenCvRuntime.resolveConfiguredThreads())

            System.setProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, "0")
            assertEquals(2, AndroidOpenCvRuntime.resolveConfiguredThreads())
        } finally {
            if (previous == null) {
                System.clearProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS)
            } else {
                System.setProperty(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, previous)
            }
        }
    }

    @Test
    fun ensureLoadedAppliesCapOnceLogsOnceAndIsThreadSafeIdempotent() {
        val loadCalls = AtomicInteger(0)
        val setCalls = AtomicInteger(0)
        val getCalls = AtomicInteger(0)
        val appliedValue = AtomicInteger(-1)
        val infoLogs = mutableListOf<String>()

        val coordinator = OpenCvRuntimeCoordinator(
            loadLibrary = { loadCalls.incrementAndGet() },
            readSysprop = { key ->
                assertEquals(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS, key)
                null
            },
            setNumThreads = { threads ->
                setCalls.incrementAndGet()
                appliedValue.set(threads)
            },
            getNumThreads = {
                getCalls.incrementAndGet()
                appliedValue.get()
            },
            logInfo = { message ->
                synchronized(infoLogs) { infoLogs += message }
            },
        )

        val workers = 8
        val startGate = CountDownLatch(1)
        val doneGate = CountDownLatch(workers)
        val allSucceeded = AtomicBoolean(true)
        repeat(workers) { idx ->
            thread(isDaemon = true) {
                try {
                    assertTrue(startGate.await(2, TimeUnit.SECONDS))
                    val ok = if (idx % 2 == 0) {
                        coordinator.ensureLoaded()
                    } else {
                        coordinator.ensureLoaded() && coordinator.ensureThreadCapApplied()
                    }
                    if (!ok) allSucceeded.set(false)
                } finally {
                    doneGate.countDown()
                }
            }
        }
        startGate.countDown()
        assertTrue(doneGate.await(5, TimeUnit.SECONDS))
        assertTrue(allSucceeded.get())

        // Follow-up calls stay idempotent no-ops.
        assertTrue(coordinator.ensureLoaded())
        assertTrue(coordinator.ensureThreadCapApplied())

        assertTrue(coordinator.isLoaded)
        assertTrue(coordinator.isThreadCapApplied)
        assertEquals(2, coordinator.configuredThreads)
        assertEquals(2, coordinator.actualThreads)
        assertEquals(1, loadCalls.get())
        assertEquals(1, setCalls.get())
        assertEquals(1, getCalls.get())
        assertEquals(listOf("OpenCV initialized numThreads=2 (configured=2)"), infoLogs)
    }

    @Test
    fun ensureThreadCapAppliedWorksWhenEngineLoadedOpenCvEarlier() {
        val loadCalls = AtomicInteger(0)
        val setCalls = AtomicInteger(0)
        val infoLogs = mutableListOf<String>()

        // Simulate HostOpenCv.load() already having loaded opencv_java4 before AndroidOpenCvRuntime ran.
        val coordinator = OpenCvRuntimeCoordinator(
            loadLibrary = { loadCalls.incrementAndGet() },
            readSysprop = { "4" },
            setNumThreads = { threads ->
                assertEquals(4, threads)
                setCalls.incrementAndGet()
            },
            getNumThreads = { 4 },
            logInfo = { infoLogs += it },
        )

        assertTrue(coordinator.ensureThreadCapApplied())
        assertTrue(coordinator.isLoaded)
        assertTrue(coordinator.isThreadCapApplied)
        assertEquals(4, coordinator.configuredThreads)
        assertEquals(4, coordinator.actualThreads)
        assertEquals(0, loadCalls.get())
        assertEquals(1, setCalls.get())
        assertEquals(listOf("OpenCV initialized numThreads=4 (configured=4)"), infoLogs)

        // Subsequent ensureLoaded() and ensureThreadCapApplied() are pure no-ops.
        assertTrue(coordinator.ensureLoaded())
        assertTrue(coordinator.ensureThreadCapApplied())
        assertEquals(0, loadCalls.get())
        assertEquals(1, setCalls.get())
        assertEquals(1, infoLogs.size)
    }

    @Test
    fun ensureThreadCapAppliedBeforeLoadFailsSafelyWithoutBlockingLaterLoad() {
        val nativeReady = AtomicBoolean(false)
        val loadCalls = AtomicInteger(0)
        val setCalls = AtomicInteger(0)
        val infoLogs = mutableListOf<String>()
        val warnLogs = mutableListOf<String>()

        val coordinator = OpenCvRuntimeCoordinator(
            loadLibrary = {
                loadCalls.incrementAndGet()
                nativeReady.set(true)
            },
            readSysprop = { "3" },
            setNumThreads = { threads ->
                if (!nativeReady.get()) {
                    throw UnsatisfiedLinkError("opencv_java4 not loaded yet")
                }
                assertEquals(3, threads)
                setCalls.incrementAndGet()
            },
            getNumThreads = { 1 }, // e.g. OpenCV runtime reporting actual != configured
            logInfo = { infoLogs += it },
            logWarn = { msg, _ -> warnLogs += msg },
        )

        // Called before OpenCV is loaded: returns false silently without poisoning state or loading .so.
        assertFalse(coordinator.ensureThreadCapApplied())
        assertFalse(coordinator.isLoaded)
        assertFalse(coordinator.isThreadCapApplied)
        assertEquals(0, loadCalls.get())
        assertTrue(infoLogs.isEmpty())
        assertTrue(warnLogs.isEmpty())

        // Later load succeeds and applies cap + logs exact actual/configured values.
        assertTrue(coordinator.ensureLoaded())
        assertTrue(coordinator.isLoaded)
        assertTrue(coordinator.isThreadCapApplied)
        assertEquals(3, coordinator.configuredThreads)
        assertEquals(1, coordinator.actualThreads)
        assertEquals(1, loadCalls.get())
        assertEquals(1, setCalls.get())
        assertEquals(listOf("OpenCV initialized numThreads=1 (configured=3)"), infoLogs)
        assertTrue(warnLogs.isEmpty())
    }

    @Test
    fun missingNativeLibraryAndLinkageErrorsAreHandledGracefully() {
        val loadCalls = AtomicInteger(0)
        val setCalls = AtomicInteger(0)

        val missingLib = OpenCvRuntimeCoordinator(
            loadLibrary = {
                loadCalls.incrementAndGet()
                throw UnsatisfiedLinkError("no opencv_java4 in java.library.path")
            },
            setNumThreads = { setCalls.incrementAndGet() },
        )
        assertFalse(missingLib.ensureLoaded())
        assertFalse(missingLib.ensureLoaded()) // cached failure avoids per-frame retries
        assertFalse(missingLib.isLoaded)
        assertFalse(missingLib.isThreadCapApplied)
        assertEquals(1, loadCalls.get())
        assertEquals(0, setCalls.get())

        // Library loads, but Core.setNumThreads throws LinkageError -> logs warning once, never crashes.
        val warnLogs = mutableListOf<String>()
        val brokenCap = OpenCvRuntimeCoordinator(
            loadLibrary = { },
            readSysprop = { "2" },
            setNumThreads = {
                setCalls.incrementAndGet()
                throw UnsatisfiedLinkError("Core.setNumThreads_0 missing")
            },
            logWarn = { msg, _ -> warnLogs += msg },
        )
        assertTrue(brokenCap.ensureLoaded())
        assertTrue(brokenCap.ensureLoaded())
        assertTrue(brokenCap.isLoaded)
        assertFalse(brokenCap.isThreadCapApplied)
        assertEquals(1, setCalls.get())
        assertEquals(1, warnLogs.size)
    }

    @Test
    fun jvmEnvironmentWithoutNativeSoHandlesSingletonAndCapturePixelsFallbackSafely() {
        // Pure-Kotlin CapturePixels.bgr must work without touching OpenCV.
        val pureInput = ByteBuffer.wrap(byteArrayOf(10, 20, 30, -1))
        assertArrayEquals(byteArrayOf(30, 20, 10), CapturePixels.bgr(pureInput, 1, 1, 4, 4))

        // On JVM unit tests without libopencv_java4.so, singleton calls never throw.
        assertFalse(AndroidOpenCvRuntime.ensureThreadCapApplied())
        assertFalse(AndroidOpenCvRuntime.ensureLoaded())
        assertFalse(CapturePixels.isNativeOpenCvAvailable())

        // bgrAppFast falls back cleanly to pure-Kotlin conversion on direct ByteBuffer.
        val direct = ByteBuffer.allocateDirect(4).apply {
            put(byteArrayOf(10, 20, 30, -1))
            rewind()
        }
        assertArrayEquals(byteArrayOf(30, 20, 10), CapturePixels.bgrAppFast(direct, 1, 1, 4, 4))
    }
}
