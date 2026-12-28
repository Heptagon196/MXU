package io.github.heptagon196.fgaa

import io.github.heptagon196.fgaa.overlay.OverlayDetectionBridge
import io.github.heptagon196.fgaa.overlay.OverlayDetectionResult
import io.github.heptagon196.fgaa.overlay.OverlayDetectionSession
import io.github.heptagon196.fgaa.overlay.OverlayMainScheduler
import io.github.heptagon196.fgaa.overlay.OverlayPollReply
import io.github.heptagon196.fgaa.overlay.OverlaySessionEvent
import io.github.heptagon196.fgaa.overlay.OverlaySessionPhase
import io.github.heptagon196.fgaa.overlay.OverlaySessionStateMachine
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchState
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM tests covering:
 * - Arch #31: Unified OverlaySessionStateMachine & foreground/server-switch lifecycle (Astra P1 #4)
 * - P1 #6: Independent 1200ms hard deadline over 5s-blocked JNI `detectPage` + late cancellation
 * - P1 #7: 10x rapid rescan/cancel exclusivity & resilient cancellation after worker shutdown
 * - P1 #10/#12 & P2 #18/#21/#23: Workbench draft preservation, SQ confirm, server mismatch, dynamic Start CTA
 */
class OverlaySessionAndDetectionTest {

    private class RealThreadScheduler : OverlayMainScheduler {
        private val exec = ScheduledThreadPoolExecutor(1) { r ->
            Thread(r, "TestMainScheduler").apply { isDaemon = true }
        }
        private val tasks = java.util.concurrent.ConcurrentHashMap<Runnable, java.util.concurrent.ScheduledFuture<*>>()

        override fun post(action: Runnable) {
            exec.execute(action)
        }

        override fun postDelayed(action: Runnable, delayMs: Long) {
            tasks[action] = exec.schedule(action, delayMs, TimeUnit.MILLISECONDS)
        }

        override fun removeCallbacks(action: Runnable) {
            tasks.remove(action)?.cancel(false)
        }

        fun shutdown() = exec.shutdownNow()
    }

    @Test
    fun sessionStateMachineEnforcesForegroundVisibilityRescanExclusivityAndSubmitFreeze() {
        val sm = OverlaySessionStateMachine(initialHostGeneration = 1L)
        assertEquals(OverlaySessionPhase.HIDDEN, sm.snapshot().phase)

        // Cannot start detection while FGO is not in foreground (Astra P1 #4)
        assertFalse(sm.dispatch(OverlaySessionEvent.BeginDetect()).accepted)

        // FGO Cn enters foreground -> IDLE
        val fgCn = sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = true, inferredServer = "Cn"))
        assertTrue(fgCn.accepted)
        assertEquals(OverlaySessionPhase.IDLE, fgCn.current.phase)

        // BeginDetect -> DETECTING; duplicate BeginDetect rejected (single-session exclusivity)
        val det = sm.dispatch(OverlaySessionEvent.BeginDetect())
        assertTrue(det.accepted)
        assertEquals(OverlaySessionPhase.DETECTING, det.current.phase)
        assertFalse(sm.dispatch(OverlaySessionEvent.BeginDetect()).accepted)

        // FGO leaves foreground mid-detection -> cancels detection & invalidates sessionToken (Astra P1 #4)
        val leftFg = sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = false, inferredServer = null))
        assertTrue(leftFg.shouldCancelDetection)
        assertEquals(OverlaySessionPhase.HIDDEN, leftFg.current.phase)
        assertTrue(leftFg.current.sessionToken > det.current.sessionToken)
        // Late DetectionSettled with old token MUST be rejected!
        assertFalse(sm.dispatch(OverlaySessionEvent.DetectionSettled(det.current.sessionToken)).accepted)

        // Return to FGO Cn -> detect -> EDITING
        sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = true, inferredServer = "Cn"))
        val det2 = sm.dispatch(OverlaySessionEvent.BeginDetect())
        val edit = sm.dispatch(OverlaySessionEvent.DetectionSettled(det2.current.sessionToken))
        assertTrue(edit.accepted)
        assertEquals(OverlaySessionPhase.EDITING, edit.current.phase)

        // BeginSubmitting -> blocks dismiss AND blocks rescan (Astra P2 #22)
        val sub = sm.dispatch(OverlaySessionEvent.BeginSubmitting(edit.current.sessionToken))
        assertTrue(sub.accepted)
        assertEquals(OverlaySessionPhase.SUBMITTING, sub.current.phase)
        assertFalse(sm.dispatch(OverlaySessionEvent.DismissWorkbench(edit.current.sessionToken)).accepted)
        assertFalse(sm.dispatch(OverlaySessionEvent.RequestRescan).accepted)

        // SubmitFailed -> returns to EDITING keeping workbench open (Astra P2 #21)
        val fail = sm.dispatch(OverlaySessionEvent.SubmitFailed(edit.current.sessionToken))
        assertTrue(fail.accepted)
        assertFalse(fail.shouldDismissWorkbench)
        assertEquals(OverlaySessionPhase.EDITING, fail.current.phase)

        // RequestRescan -> CANCELLING with rescanPending = true; duplicate rescan & non-rescan BeginDetect rejected!
        val rescan = sm.dispatch(OverlaySessionEvent.RequestRescan)
        assertTrue(rescan.accepted)
        assertTrue(rescan.shouldDismissWorkbench)
        assertTrue(rescan.current.rescanPending)
        assertFalse(sm.dispatch(OverlaySessionEvent.RequestRescan).accepted)
        assertFalse(sm.dispatch(OverlaySessionEvent.BeginDetect(fromRescan = false)).accepted)
        assertTrue(sm.dispatch(OverlaySessionEvent.BeginDetect(fromRescan = true)).accepted)

        // Switching foreground server from Cn -> Jp while open cancels & dismisses stale Cn session (Astra P1 #4)
        val det3Token = sm.snapshot().sessionToken
        sm.dispatch(OverlaySessionEvent.DetectionSettled(det3Token))
        assertEquals(OverlaySessionPhase.EDITING, sm.snapshot().phase)
        val switchedToJp = sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = true, inferredServer = "Jp"))
        assertTrue(switchedToJp.serverSwitched)
        assertTrue(switchedToJp.shouldDismissWorkbench)
        assertEquals(OverlaySessionPhase.IDLE, switchedToJp.current.phase)
    }

    @Test
    fun blocked5SecondDetectJniTriggersIndependentHardDeadlineAndCancelsLateTaskEvenAfterDestroy() {
        // Astra P1 #6 & #7: JNI detectPage blocks 5s; independent deadline fires promptly and
        // when JNI eventually returns taskId (even after session.destroy()), cancellation STILL fires!
        val scheduler = RealThreadScheduler()
        val cancelExecutor = Executors.newSingleThreadExecutor()
        val releaseBlockedJni = CountDownLatch(1)
        val lateCancelReceived = CountDownLatch(1)
        val cancelledPairs = CopyOnWriteArrayList<Pair<String, Long>>()
        val settledResults = CopyOnWriteArrayList<OverlayDetectionResult>()
        val settledLatch = CountDownLatch(1)

        val bridge = object : OverlayDetectionBridge {
            override fun prepareCaptureIfNeeded() {}
            override fun startDetect(revision: Long, server: String): Pair<String, Long> {
                // Simulates a 5-second blocking Rust/Shizuku JNI stall!
                releaseBlockedJni.await(5, TimeUnit.SECONDS)
                return "home" to 777L
            }

            override fun pollDetect(instanceId: String, taskId: Long, cancel: Boolean): OverlayPollReply {
                if (cancel) {
                    cancelledPairs.add(instanceId to taskId)
                    lateCancelReceived.countDown()
                }
                return OverlayPollReply(active = false)
            }

            override fun readDetectionResultMode(taskId: Long): String? = null
        }

        val session = OverlayDetectionSession(
            bridge = bridge,
            mainScheduler = scheduler,
            cancellationExecutor = cancelExecutor,
            clockMs = { System.nanoTime() / 1_000_000L },
            timeoutMs = 150L, // Fast equivalent of 1200ms hard deadline to keep unit test brisk
            pollIntervalMs = 20L,
        )

        try {
            val t0 = System.nanoTime()
            assertTrue(session.start(sessionToken = 1L, revision = 1L, server = "Cn", availableModes = setOf("Battle", "FP")) { res ->
                settledResults.add(res)
                settledLatch.countDown()
            })

            // Independent main-thread deadline MUST fire while detectPage is STILL blocked!
            assertTrue("Expected independent deadline to fire before 5s JNI unblocks", settledLatch.await(1, TimeUnit.SECONDS))
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
            assertTrue("Expected deadline to fire well under 1000ms (actual=${elapsedMs}ms)", elapsedMs < 1000L)
            assertEquals(1, settledResults.size)
            assertTrue(settledResults[0] is OverlayDetectionResult.TimedOut)

            // Now destroy the session (shuts down worker) BEFORE blocked JNI returns!
            session.destroy()
            releaseBlockedJni.countDown()

            // Dedicated cancellation channel MUST still receive pollDetect("home", 777, cancel=true)!
            assertTrue("Expected late cancel on resilient channel even after destroy()", lateCancelReceived.await(2, TimeUnit.SECONDS))
            assertEquals(listOf("home" to 777L), cancelledPairs)
            // Callback must never fire a second time!
            assertEquals(1, settledResults.size)
        } finally {
            releaseBlockedJni.countDown()
            scheduler.shutdown()
            cancelExecutor.shutdownNow()
        }
    }

    @Test
    fun rapidTenTimesRescanAndCancelStressLeavesZeroOrphanedDetectionTasks() {
        // Astra P1 #7 & #33: 10 rapid start + cancel cycles never leak tasks or fire duplicate callbacks.
        val scheduler = RealThreadScheduler()
        val cancelExecutor = Executors.newSingleThreadExecutor()
        val startedIds = CopyOnWriteArrayList<Long>()
        val cancelledIds = CopyOnWriteArrayList<Long>()
        val nextId = AtomicLong(100L)
        val callbacks = AtomicInteger(0)

        val bridge = object : OverlayDetectionBridge {
            override fun prepareCaptureIfNeeded() {}
            override fun startDetect(revision: Long, server: String): Pair<String, Long> {
                val id = nextId.incrementAndGet()
                startedIds.add(id)
                return "home" to id
            }

            override fun pollDetect(instanceId: String, taskId: Long, cancel: Boolean): OverlayPollReply {
                if (cancel) cancelledIds.add(taskId)
                return OverlayPollReply(active = !cancel)
            }

            override fun readDetectionResultMode(taskId: Long): String? = null
        }

        val session = OverlayDetectionSession(
            bridge = bridge,
            mainScheduler = scheduler,
            cancellationExecutor = cancelExecutor,
            clockMs = { System.nanoTime() / 1_000_000L },
            timeoutMs = 1200L,
            pollIntervalMs = 20L,
        )

        try {
            for (i in 1..10) {
                val started = session.start(
                    sessionToken = i.toLong(),
                    revision = 1L,
                    server = "Cn",
                    availableModes = setOf("Battle", "FP"),
                ) {
                    callbacks.incrementAndGet()
                }
                assertTrue("Cycle $i should start", started)
                // Second overlapping start while active MUST be rejected (single-session exclusivity)
                assertFalse(session.start(999L + i, 1L, "Cn", setOf("Battle")) {})
                Thread.sleep(15L)
                session.cancelActive(deliverCallback = true)
            }
            // Wait briefly for resilient cancellation executor to drain
            val drainLatch = CountDownLatch(1)
            cancelExecutor.execute { drainLatch.countDown() }
            assertTrue(drainLatch.await(2, TimeUnit.SECONDS))

            assertEquals("Every cycle must fire callback exactly once", 10, callbacks.get())
            assertEquals("Every started detection task must be cancelled with zero leaks", startedIds.toSet(), cancelledIds.toSet())
            assertFalse(session.isDetecting)
        } finally {
            session.destroy()
            scheduler.shutdown()
            cancelExecutor.shutdownNow()
        }
    }

    @Test
    fun workbenchStatePreservesDraftAcrossTabAndRescanGuardsSqAndPresetServerMismatchAndFormatsStartLabel() {
        val state = OverlayWorkbenchState()
        val strings = OverlayStrings(start = "开始", startWithRuns = "开始 · %1\$d 局")
        state.syncServer(nextResolvedServer = "Cn", nextForegroundServer = "Cn")

        // Hydrate baseline and edit draft (Astra P2 #21)
        val draft = state.draftFor(
            server = "Cn",
            mode = "Battle",
            hydratedBaseline = mapOf(
                "refill_resource" to "none",
                "refill_count" to 0L,
                "should_limit_runs" to false,
                "limit_runs" to 1L,
            ),
        )
        assertEquals("开始", state.formatStartButtonLabel(strings, "Cn", "Battle"))

        state.updateDraftField("Cn", "Battle", "should_limit_runs", true)
        state.updateDraftField("Cn", "Battle", "limit_runs", 10L)
        assertEquals("开始 · 10 局", state.formatStartButtonLabel(strings, "Cn", "Battle"))

        // Switch tabs & rescan on same server -> draft MUST survive!
        state.activeTab = 1
        state.syncServer(nextResolvedServer = "Cn", nextForegroundServer = "Cn")
        val afterRescan = state.draftFor("Cn", "Battle", mapOf("should_limit_runs" to false, "limit_runs" to 1L))
        assertEquals(true, afterRescan["should_limit_runs"])
        assertEquals(10L, afterRescan["limit_runs"])
        assertEquals(10L, draft["limit_runs"])

        // Selecting SQ requires explicit confirmation before Start is enabled (Astra P1 #10)
        state.updateDraftField("Cn", "Battle", "refill_resource", "SQ")
        assertTrue(state.requiresSqConfirmation("Cn", "Battle"))
        assertFalse(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true))
        state.sqConfirmed = true
        assertTrue(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true))
        // Changing refill resource resets confirmation
        state.updateDraftField("Cn", "Battle", "refill_resource", "Gold")
        assertFalse(state.sqConfirmed)
        assertTrue(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true))

        // Preset server mismatch guard: Cn foreground vs Jp preset -> disabled until confirmed (Astra P1 #12)
        assertTrue(state.isPresetServerMismatched("Jp"))
        assertFalse(state.isPresetServerMismatched("Cn"))
        assertFalse(state.canStartPreset("preset-jp-1", "Jp"))
        assertTrue(state.canStartPreset("preset-cn-1", "Cn"))
        state.serverMismatchConfirmedPresetId = "preset-jp-1"
        assertTrue(state.canStartPreset("preset-jp-1", "Jp"))

        // Switching foreground server to Jp clears Cn draft cleanly (Astra P1 #4 & P2 #21)
        state.syncServer(nextResolvedServer = "Jp", nextForegroundServer = "Jp")
        val jpFresh = state.draftFor("Jp", "Battle", mapOf("should_limit_runs" to false, "limit_runs" to 1L))
        assertEquals(false, jpFresh["should_limit_runs"])
        assertNull(state.serverMismatchConfirmedPresetId)

        // Abnormal stop outcome dismissed strictly by runId (Astra P2 #23)
        val err1 = OverlayRunOutcome("run-1", 10L, "Battle", "attention", "inventory_full", null, abnormal = true)
        val err2 = OverlayRunOutcome("run-2", 11L, "Battle", "attention", "inventory_full", null, abnormal = true)
        assertTrue(state.shouldShowAbnormalOutcome(err1))
        state.dismissOutcome("run-1")
        assertFalse(state.shouldShowAbnormalOutcome(err1))
        assertTrue("New run with same error code must still show notice", state.shouldShowAbnormalOutcome(err2))
    }

    @Test
    fun detectTaskExecutionEventsNeverClobberDetectingSessionOrBlockWorkbenchOpening() {
        val sm = OverlaySessionStateMachine(initialHostGeneration = 1L)
        sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = true, inferredServer = "Cn"))

        // Enter DETECTING (simulating user tapping the idle floating play button)
        val det = sm.dispatch(OverlaySessionEvent.BeginDetect())
        assertTrue(det.accepted)
        assertEquals(OverlaySessionPhase.DETECTING, det.current.phase)

        // Simulate FGAA_Detect triggering NativeFgaBridge.run() -> RunControls.refresh() -> TaskExecutionChanged
        val duringDetectStart = sm.dispatch(OverlaySessionEvent.TaskExecutionChanged(running = true, paused = false))
        assertFalse("TaskExecutionChanged(true) must NOT overwrite DETECTING", duringDetectStart.accepted)
        assertEquals(OverlaySessionPhase.DETECTING, sm.snapshot().phase)

        val duringDetectEnd = sm.dispatch(OverlaySessionEvent.TaskExecutionChanged(running = false, paused = false))
        assertFalse("TaskExecutionChanged(false) must NOT overwrite DETECTING", duringDetectEnd.accepted)
        assertEquals(OverlaySessionPhase.DETECTING, sm.snapshot().phase)

        // Detection settles -> MUST be accepted and open workbench into EDITING!
        val settled = sm.dispatch(OverlaySessionEvent.DetectionSettled(det.current.sessionToken))
        assertTrue("DetectionSettled must succeed after FGAA_Detect finishes", settled.accepted)
        assertEquals(OverlaySessionPhase.EDITING, settled.current.phase)

        // Conversely, a genuine external executable task starting while EDITING MUST dismiss workbench.
        val externalStart = sm.dispatch(OverlaySessionEvent.TaskExecutionChanged(running = true, paused = false))
        assertTrue(externalStart.accepted)
        assertTrue(externalStart.shouldDismissWorkbench)
        assertEquals(OverlaySessionPhase.RUNNING, externalStart.current.phase)

        // And when that executable task finishes, show() reconciling TaskExecutionChanged(false) -> ForegroundChanged(true)
        // must cleanly re-enable BeginDetect without getting stuck in RUNNING.
        sm.dispatch(OverlaySessionEvent.TaskExecutionChanged(running = false, paused = false))
        sm.dispatch(OverlaySessionEvent.ForegroundChanged(visible = true, inferredServer = "Cn"))
        val nextDet = sm.dispatch(OverlaySessionEvent.BeginDetect())
        assertTrue("BeginDetect must succeed again after external task ends", nextDet.accepted)
        assertEquals(OverlaySessionPhase.DETECTING, nextDet.current.phase)

        // Verify settlement ordering: onSettled runs BEFORE onStateChanged, and detection taskId is tracked
        val order = CopyOnWriteArrayList<String>()
        val scheduler = RealThreadScheduler()
        val settledLatch = CountDownLatch(1)
        val bridge = object : OverlayDetectionBridge {
            override fun prepareCaptureIfNeeded() = Unit
            override fun startDetect(revision: Long, server: String): Pair<String, Long> = "inst-1" to 4242L
            override fun pollDetect(instanceId: String, taskId: Long, cancel: Boolean): OverlayPollReply =
                OverlayPollReply(active = false)
            override fun readDetectionResultMode(taskId: Long): String = "Battle"
        }
        val session = OverlayDetectionSession(
            bridge = bridge,
            mainScheduler = scheduler,
            clockMs = { System.nanoTime() / 1_000_000L },
            onStateChanged = { order.add("stateChanged") },
        )
        try {
            assertTrue(
                session.start(
                    sessionToken = 7L,
                    revision = 1L,
                    server = "Cn",
                    availableModes = setOf("Battle"),
                ) {
                    order.add("settled")
                    settledLatch.countDown()
                },
            )
            assertTrue(settledLatch.await(3, TimeUnit.SECONDS))
            Thread.sleep(60L)
            assertTrue("Detection taskId must remain recognized so RunControls never flashes stop pill", session.isDetectionTaskId(4242L))
            val settledIdx = order.indexOf("settled")
            val lastStateChangedIdx = order.lastIndexOf("stateChanged")
            assertTrue("onSettled must execute before final onStateChanged refresh", settledIdx >= 0 && lastStateChangedIdx > settledIdx)
        } finally {
            session.destroy()
            scheduler.shutdown()
        }
    }
}
