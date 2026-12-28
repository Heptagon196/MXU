package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class AndroidMemoryPressureTest {
    @Test
    fun policyEvaluatesAllTrimLevelsForIdleAndActiveTasks() {
        // Below TRIM_MEMORY_RUNNING_LOW (10): no eviction.
        for (level in listOf(-1, 0, AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_MODERATE)) {
            assertFalse("level=$level idle", AndroidMemoryPressurePolicy.shouldTrimIdleCaches(level, taskRunning = false))
            assertFalse("level=$level running", AndroidMemoryPressurePolicy.shouldTrimIdleCaches(level, taskRunning = true))
            val idleDecision = AndroidMemoryPressurePolicy.evaluate(level, taskRunning = false)
            assertFalse(idleDecision.trimRustIdleCaches)
            assertFalse(idleDecision.trimAvatarVisionIdleCache)
            assertFalse(idleDecision.trimAvatarVisionNonBattlePartitions)
        }

        // TRIM_MEMORY_RUNNING_LOW (10): trim Rust idle caches + idle OCR runtime; keep AvatarVision warm.
        for (running in listOf(false, true)) {
            val decision = AndroidMemoryPressurePolicy.evaluate(
                AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_LOW,
                taskRunning = running,
            )
            assertTrue(decision.trimRustIdleCaches)
            assertTrue(decision.trimIdleOcrRuntime)
            assertFalse(decision.trimAvatarVisionIdleCache)
            assertFalse(decision.trimAvatarVisionNonBattlePartitions)
        }

        // TRIM_MEMORY_UI_HIDDEN (20):
        // Trim Rust idle caches + idle OCR + non-battle AvatarVision partitions, keep battle ORT warm.
        for (running in listOf(false, true)) {
            assertTrue("level=20 running=$running", AndroidMemoryPressurePolicy.shouldTrimIdleCaches(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN, taskRunning = running))
            val decision = AndroidMemoryPressurePolicy.evaluate(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN, taskRunning = running)
            assertTrue(decision.trimRustIdleCaches)
            assertTrue(decision.trimIdleOcrRuntime)
            assertFalse("level=20 should not evict full ORT yet", decision.trimAvatarVisionIdleCache)
            assertTrue("level=20 should trim non-battle partitions", decision.trimAvatarVisionNonBattlePartitions)
        }

        // TRIM_MEMORY_RUNNING_CRITICAL (15), BACKGROUND (40), MODERATE (60), COMPLETE (80):
        // On Android <14, active Foreground Services receive RUNNING_CRITICAL (15) instead of BACKGROUND (40).
        // B6: AvatarVisionService scopes activeRefCount to active inference calls (withActiveRuntime),
        // so evictIdleSharedCache() is safe for BOTH idle AND active long-running tasks!
        for (level in listOf(
            AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_CRITICAL,
            AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND,
            AndroidMemoryPressurePolicy.TRIM_MEMORY_MODERATE,
            AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE,
        )) {
            for (running in listOf(false, true)) {
                assertTrue("level=$level running=$running", AndroidMemoryPressurePolicy.shouldTrimIdleCaches(level, taskRunning = running))
                val decision = AndroidMemoryPressurePolicy.evaluate(level, taskRunning = running)
                assertTrue(decision.trimRustIdleCaches)
                assertTrue(decision.trimIdleOcrRuntime)
                assertTrue("level=$level running=$running should evict idle AvatarVision ORT", decision.trimAvatarVisionIdleCache)
                assertFalse(decision.trimAvatarVisionNonBattlePartitions)
            }
        }
    }

    @Test
    fun dispatcherCoalescesDuplicatesAllowsEscalationAndEvictsIdleVisionWhileRunning() {
        var nowMs = 1_000L
        var taskRunning = true
        val queued = mutableListOf<Runnable>()
        val rustCalls = mutableListOf<Int>()
        var visionCalls = 0
        var nonBattleCalls = 0

        val dispatcher = MemoryPressureDispatcher(
            coalesceWindowMs = 250L,
            clockMs = { nowMs },
            isTaskRunning = { taskRunning },
            submitAsync = { queued.add(it) },
            notifyRustTrim = { level -> rustCalls.add(level); true },
            evictIdleAvatarVision = { visionCalls++; 1 },
            evictNonBattleAvatarVision = { nonBattleCalls++; 1 },
        )

        // Level below threshold is ignored without scheduling.
        assertFalse(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_MODERATE))
        assertTrue(queued.isEmpty())

        // Application + MainActivity both fire UI_HIDDEN (20) 5ms apart -> coalesced to 1 background task.
        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN))
        nowMs = 1_005L
        assertFalse(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN))
        assertFalse(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_LOW))
        assertEquals(1, queued.size)

        // Escalating to BACKGROUND (40) within coalesce window is NOT suppressed.
        nowMs = 1_010L
        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND))
        assertEquals(2, queued.size)

        // Run both queued jobs while taskRunning == true -> UI_HIDDEN trims non-battle partitions,
        // BACKGROUND evicts idle ORT runtime even during active task (B6).
        queued.forEach { it.run() }
        queued.clear()
        assertEquals(listOf(20, 40), rustCalls)
        assertEquals(1, nonBattleCalls)
        assertEquals(1, visionCalls)

        // Task ends right away (still within 250ms window) and BACKGROUND (40) arrives -> NOT coalesced.
        taskRunning = false
        nowMs = 1_050L
        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND))
        assertEquals(1, queued.size)
        queued.removeAt(0).run()
        assertEquals(listOf(20, 40, 40), rustCalls)
        assertEquals(2, visionCalls)

        // After coalesce window expires, same level dispatches again.
        nowMs = 1_300L
        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND))
        assertEquals(1, queued.size)
    }

    @Test
    fun dispatcherRunsStrictlyOffCallerThreadAndSwallowsUnsatisfiedLinkError() {
        val worker = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "test-memory-trim-worker")
        }
        try {
            val callerThreadName = Thread.currentThread().name
            val workerThreadName = AtomicReference<String>()
            val done = CountDownLatch(1)
            val visionCalled = AtomicBoolean(false)

            val dispatcher = MemoryPressureDispatcher(
                clockMs = { 5_000L },
                isTaskRunning = { false },
                submitAsync = { runnable ->
                    worker.execute {
                        workerThreadName.set(Thread.currentThread().name)
                        try {
                            runnable.run()
                        } finally {
                            done.countDown()
                        }
                    }
                },
                notifyRustTrim = { throw UnsatisfiedLinkError("native lib absent on JVM test") },
                evictIdleAvatarVision = { visionCalled.set(true); 1 },
            )

            assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE))
            assertTrue(done.await(2, TimeUnit.SECONDS))
            assertNotEquals("Trim must execute off caller/main thread", callerThreadName, workerThreadName.get())
            assertEquals("test-memory-trim-worker", workerThreadName.get())
            assertTrue("AvatarVision eviction must still run even if JNI symbol is absent", visionCalled.get())
        } finally {
            worker.shutdownNow()
        }
    }

    @Test
    fun dispatcherAllowsIdleVisionEvictionOnCompleteEvenIfTaskStartedBeforeWorkerRuns() {
        var taskRunning = false
        val queued = mutableListOf<Runnable>()
        val rustCalls = mutableListOf<Int>()
        var visionCalls = 0

        val dispatcher = MemoryPressureDispatcher(
            clockMs = { 10_000L },
            isTaskRunning = { taskRunning },
            submitAsync = { queued.add(it) },
            notifyRustTrim = { level -> rustCalls.add(level); true },
            evictIdleAvatarVision = { visionCalls++; 1 },
        )

        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE))
        taskRunning = true
        queued.single().run()

        assertEquals(listOf(80), rustCalls)
        assertEquals("B6 allows evictIdleSharedCache() safely even while task is active", 1, visionCalls)
    }
}
