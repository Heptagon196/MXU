package io.github.heptagon196.fgaa

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HeadlessPiSandboxTest {

    private class FakePiDriver(
        private val steps: List<String>,
        override val sandboxStartupMs: Long = 35L,
        override val bundleLoadMs: Long = 42L,
    ) : PiJsIsolateDriver {
        private var index = 0
        private val closedFlag = AtomicBoolean(false)
        val resumePayloads = mutableListOf<String>()
        val cancelCalls = mutableListOf<String>()

        override val isClosed: Boolean
            get() = closedFlag.get()

        override fun ping(): String =
            """{"ok":true,"piCoreVersion":"1.10.0","bundleVersion":"1","skillCount":6,"toolCount":4,"hasTextEncoder":true,"hasAbortController":true}"""

        override fun startRecoverySession(requestJson: String): String = nextStep()

        override fun resumeHostCall(sessionId: String, callId: String, resultJson: String): String {
            resumePayloads.add(resultJson)
            return nextStep()
        }

        override fun cancelSession(sessionId: String, reason: String): String {
            cancelCalls.add(reason)
            return """{"status":"cancelled","sessionId":"$sessionId","runId":"run-1","incidentId":"inc-1","outcome":"cancelled","actionsExecuted":0,"toolCallsCount":0,"modelCallsCount":1,"assistantSummary":""}"""
        }

        override fun getSessionState(sessionId: String): String =
            """{"sessionId":"$sessionId","status":"running"}"""

        private fun nextStep(): String {
            check(!closedFlag.get()) { "Isolate closed" }
            val step = steps[index.coerceAtMost(steps.lastIndex)]
            index++
            return step
        }

        override fun close() {
            closedFlag.set(true)
        }
    }

    @Test
    fun fullMultiTurnRecoveryLoopExecutesToolsAndAlwaysClosesIsolate() {
        val steps = listOf(
            """{"status":"awaiting_host","sessionId":"pi-1","runId":"run-1","stepIndex":1,"hostCall":{"callId":"c1","kind":"llm_chat","payload":{"requestId":"req-1","providerId":"mock","model":"mock-gpt","messages":[]}}}""",
            """{"status":"awaiting_host","sessionId":"pi-1","runId":"run-1","stepIndex":2,"hostCall":{"callId":"c2","kind":"capture_frame","payload":{}}}""",
            """{"status":"awaiting_host","sessionId":"pi-1","runId":"run-1","stepIndex":3,"hostCall":{"callId":"c3","kind":"click_target","payload":{"targetId":"btn_retry_network","semantic":"network_retry","operationId":"op-1","x":540,"y":1200}}}""",
            """{"status":"awaiting_host","sessionId":"pi-1","runId":"run-1","stepIndex":4,"hostCall":{"callId":"c4","kind":"llm_chat","payload":{"requestId":"req-2","providerId":"mock","model":"mock-gpt","messages":[]}}}""",
            """{"status":"completed","sessionId":"pi-1","runId":"run-1","incidentId":"inc-1","outcome":"recovered","actionsExecuted":1,"toolCallsCount":2,"modelCallsCount":2,"assistantSummary":"Clicked network retry and confirmed battle resumed","events":[{"seq":1,"ts":1000,"kind":"recovered","detail":"ok"}]}""",
        )
        val fakeDriver = FakePiDriver(steps)
        val supervisor = NativeTaskSupervisor(clockMs = { 1000L }, runIdGenerator = { "run-1" })
        val accepted = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 1L,
            taskLabel = "Battle",
            authorizedSessionEpoch = 10L,
        )
        supervisor.markRunning(accepted.runEpoch)

        val gate = NativeRecoveryActionGate(
            supervisor = supervisor,
            expectedRunEpoch = accepted.runEpoch,
            expectedAuthEpoch = 10L,
            expectedConnectionGeneration = 7L,
            expectedDisplayId = 0,
            simulationMode = true,
            connectionProbe = {
                ActiveConnectionState(
                    active = true,
                    connectionMode = "LOCAL_SHIZUKU",
                    displayId = 0,
                    connectionGeneration = 7L,
                    captureSession = 7,
                    width = 1080,
                    height = 2400,
                    orientation = "portrait",
                    screenLocked = false,
                    foregroundGuardBlocked = false,
                    foregroundGuardState = "MATCHED",
                    gamePackage = "com.bilibili.fatego",
                )
            },
        )

        var llmCalls = 0
        val gateway = object : HeadlessPiHostGateway {
            override fun executeLlmChat(requestId: String, payload: JsonObject): HostCallResult {
                llmCalls++
                return HostCallResult(
                    ok = true,
                    data = buildJsonObject {
                        put("requestId", requestId)
                        put("content", "ok")
                    },
                )
            }

            override fun cancelLlmChat(requestId: String): Boolean = false
            override fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                gate.captureFrame(sessionId, runId, payload)

            override fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                gate.clickTarget(sessionId, runId, payload)

            override fun recordEvent(sessionId: String, runId: String, payload: JsonObject) {}
        }

        val engine = HeadlessPiStepEngine(
            driverFactory = { fakeDriver },
            hostGateway = gateway,
        )
        val result = engine.execute(
            buildJsonObject {
                put("runId", "run-1")
                put("sessionId", "pi-1")
                put("incidentId", "inc-1")
                put("maxSteps", 10)
                put("maxClicks", 2)
            },
        )

        assertEquals("completed", result.status)
        assertEquals("recovered", result.outcome)
        assertEquals(2, llmCalls)
        assertEquals(2, result.modelCallsCount)
        assertEquals(2, result.toolCallsCount)
        assertEquals(1, result.actionsExecuted)
        assertEquals(0, result.lateClicksBlocked)
        assertEquals(35L, result.sandboxStartupMs)
        assertEquals(42L, result.bundleLoadMs)
        assertEquals("1.10.0", result.ping?.piCoreVersion)
        assertTrue("Isolate must be closed immediately after session completes", fakeDriver.isClosed)
    }

    @Test
    fun midFlightLlmCancellationAbortsHttpClosesIsolateAndGuaranteesZeroLateClicks() {
        val steps = listOf(
            """{"status":"awaiting_host","sessionId":"pi-cancel","runId":"run-c","stepIndex":1,"hostCall":{"callId":"c1","kind":"llm_chat","payload":{"requestId":"req-slow-1","providerId":"mock","model":"mock-gpt","messages":[]}}}""",
            """{"status":"awaiting_host","sessionId":"pi-cancel","runId":"run-c","stepIndex":2,"hostCall":{"callId":"c2","kind":"click_target","payload":{"targetId":"btn_retry_network","semantic":"network_retry","operationId":"op-late","x":500,"y":500}}}""",
        )
        val fakeDriver = FakePiDriver(steps)
        val llmEntered = CountDownLatch(1)
        val llmCancelled = CountDownLatch(1)
        val cancelledReqIds = mutableListOf<String>()
        val clicksExecuted = AtomicInteger(0)

        val gateway = object : HeadlessPiHostGateway {
            override fun executeLlmChat(requestId: String, payload: JsonObject): HostCallResult {
                llmEntered.countDown()
                llmCancelled.await(3, TimeUnit.SECONDS)
                return HostCallResult(ok = false, error = "AI_CANCELLED: notification_stop_task")
            }

            override fun cancelLlmChat(requestId: String): Boolean {
                cancelledReqIds.add(requestId)
                llmCancelled.countDown()
                return true
            }

            override fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                HostCallResult(ok = true)

            override fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult {
                clicksExecuted.incrementAndGet()
                return HostCallResult(ok = true)
            }

            override fun recordEvent(sessionId: String, runId: String, payload: JsonObject) {}
        }

        val engine = HeadlessPiStepEngine(
            driverFactory = { fakeDriver },
            hostGateway = gateway,
        )
        var result: HeadlessPiSessionResult? = null
        val worker = Thread {
            result = engine.execute(
                buildJsonObject {
                    put("runId", "run-c")
                    put("sessionId", "pi-cancel")
                    put("incidentId", "inc-c")
                },
            )
        }
        worker.start()

        assertTrue("Worker should enter executeLlmChat", llmEntered.await(3, TimeUnit.SECONDS))
        engine.cancel("notification_stop_task")
        worker.join(3_000L)

        assertNotNull(result)
        assertEquals("cancelled", result!!.status)
        assertEquals(listOf("req-slow-1"), cancelledReqIds)
        assertEquals("Zero late clicks must execute after cancel", 0, clicksExecuted.get())
        assertEquals(0, result!!.actionsExecuted)
        assertTrue("Isolate must be closed on cancellation", fakeDriver.isClosed)
    }

    @Test
    fun actionGateBlocksForbiddenSemanticsDisconnectedSessionsLockscreenAndRevokedAuth() {
        val supervisor = NativeTaskSupervisor(clockMs = { 2000L }, runIdGenerator = { "run-gate" })
        val accepted = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 9L,
            taskLabel = "Battle",
            authorizedSessionEpoch = 50L,
        )
        supervisor.markRunning(accepted.runEpoch)

        var conn = ActiveConnectionState(
            active = true,
            connectionMode = "VIRTUAL_SHIZUKU",
            displayId = 12,
            connectionGeneration = 3L,
            captureSession = 3,
            width = 1280,
            height = 720,
            orientation = "landscape",
            screenLocked = false,
            foregroundGuardBlocked = false,
            foregroundGuardState = "DISABLED",
            gamePackage = "com.bilibili.fatego",
        )
        val gate = NativeRecoveryActionGate(
            supervisor = supervisor,
            expectedRunEpoch = accepted.runEpoch,
            expectedAuthEpoch = 50L,
            expectedConnectionGeneration = 3L,
            expectedDisplayId = 12,
            simulationMode = true,
            connectionProbe = { conn },
        )

        // Forbidden semantic must be blocked.
        val forbidden = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_apple")
                put("semantic", "refill_ap")
                put("operationId", "op-forbid")
                put("x", 640)
                put("y", 360)
            },
        )
        assertFalse(forbidden.ok)
        assertTrue(forbidden.error!!.contains("FORBIDDEN_RECOVERY_SEMANTIC"))

        // Allowed click succeeds once; duplicate operationId is blocked.
        val allowed = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_retry")
                put("semantic", "network_retry")
                put("operationId", "op-unique-1")
                put("x", 640)
                put("y", 360)
            },
        )
        assertTrue(allowed.ok)
        val dup = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_retry")
                put("semantic", "network_retry")
                put("operationId", "op-unique-1")
                put("x", 640)
                put("y", 360)
            },
        )
        assertFalse(dup.ok)
        assertTrue(dup.error!!.contains("DUPLICATE_OPERATION_ID"))

        // Connection generation drift blocks click.
        conn = conn.copy(connectionGeneration = 4L)
        val drift = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_retry")
                put("semantic", "network_retry")
                put("operationId", "op-drift")
                put("x", 640)
                put("y", 360)
            },
        )
        assertFalse(drift.ok)
        assertTrue(drift.error!!.contains("CONNECTION_GENERATION_MISMATCH"))

        // Lockscreen blocks click.
        conn = conn.copy(connectionGeneration = 3L, screenLocked = true)
        val locked = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_retry")
                put("semantic", "network_retry")
                put("operationId", "op-lock")
                put("x", 640)
                put("y", 360)
            },
        )
        assertFalse(locked.ok)
        assertTrue(locked.error!!.contains("SCREEN_LOCKED"))

        // Auth revocation in NativeTaskSupervisor immediately fences further actions.
        conn = conn.copy(screenLocked = false)
        supervisor.onCaptureOrPermissionLost("service_disconnected", "Lost Shizuku")
        val revoked = gate.clickTarget(
            "s1",
            "run-gate",
            buildJsonObject {
                put("targetId", "btn_retry")
                put("semantic", "network_retry")
                put("operationId", "op-revoked")
                put("x", 640)
                put("y", 360)
            },
        )
        assertFalse(revoked.ok)
        assertTrue(
            revoked.error!!.contains("RECOVERY_CANCELLED") ||
                revoked.error!!.contains("RECOVERY_AUTH_REVOKED_OR_FENCED"),
        )
    }

    @Test
    fun recoveryRecordStoreRestoresHistoryOnProcessRestartWithoutReusingOldAuthorization() {
        val tempDir = File(System.getProperty("java.io.tmpdir"), "fgaa-pi-store-${System.nanoTime()}")
        val recordFile = File(tempDir, "android-background-pi-recovery.json")
        try {
            val storeBeforeKill = RecoveryRecordStore(recordFile, clockMs = { 10_000L })
            val inFlightRecord = PersistedRecoveryRecord(
                runId = "run-before-kill",
                runEpoch = 3L,
                sessionId = "pi-live-1",
                incidentId = "inc-kill",
                connectionMode = "LOCAL_SHIZUKU",
                displayId = 0,
                status = "running",
                outcome = "in_progress",
                simulationMode = true,
                actionsExecuted = 0,
                toolCallsCount = 1,
                modelCallsCount = 1,
                lateClicksBlocked = 0,
                sandboxStartupMs = 45L,
                bundleLoadMs = 50L,
                totalDurationMs = 0L,
                assistantSummary = "",
                startedAtMs = 9_500L,
                updatedAtMs = 10_000L,
                finishedAtMs = null,
            )
            storeBeforeKill.save(inFlightRecord, listOf(inFlightRecord))

            // Verify disk JSON explicitly forbids auto-resume.
            val rawDisk = recordFile.readText(Charsets.UTF_8)
            assertTrue(rawDisk.contains("\"authorizedForAutoResume\":false"))

            // Simulate process restart after `am force-stop`.
            val storeAfterRestart = RecoveryRecordStore(recordFile, clockMs = { 20_000L })
            val loaded = storeAfterRestart.loadOnProcessStart()

            assertTrue(loaded.restoredFromDisk)
            assertTrue(loaded.interruptedRecordCleared)
            assertNotNull(loaded.lastRecord)
            assertEquals("run-before-kill", loaded.lastRecord!!.runId)
            assertEquals("interrupted_process_died", loaded.lastRecord!!.status)
            assertEquals("PROCESS_RESTART_AUTH_CLEARED", loaded.lastRecord!!.errorCode)
            assertTrue(loaded.lastRecord!!.priorAuthEpochCleared)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun jsStringLiteralSafelyEscapesSpecialCharactersAndUnicodeLineSeparators() {
        val raw = "a\"b\\c\nd\re\u2028f\u2029g"
        val escaped = AndroidJavaScriptIsolateDriver.jsStringLiteral(raw)
        assertEquals("\"a\\\"b\\\\c\\nd\\re\\u2028f\\u2029g\"", escaped)
    }

    @Test
    fun staleDelayedAbortCannotClobberNewerSessionLastRecord() {
        val newerCompleted = PersistedRecoveryRecord(
            runId = "run-rapid-05",
            runEpoch = 5L,
            sessionId = "pi-new-5",
            incidentId = "inc-5",
            connectionMode = "VIRTUAL_SHIZUKU",
            displayId = 22,
            status = "completed",
            outcome = "recovered_ai",
            simulationMode = true,
            actionsExecuted = 1,
            toolCallsCount = 2,
            modelCallsCount = 3,
            lateClicksBlocked = 0,
            sandboxStartupMs = 110L,
            bundleLoadMs = 35L,
            totalDurationMs = 250L,
            assistantSummary = "Recovered",
            startedAtMs = 20_000L,
            updatedAtMs = 20_250L,
            finishedAtMs = 20_250L,
        )
        val staleAborted = newerCompleted.copy(
            runId = "run-rapid-04",
            runEpoch = 4L,
            sessionId = "pi-old-4",
            incidentId = "inc-4",
            status = "cancelled",
            outcome = "cancelled_before_sandbox",
            actionsExecuted = 0,
            errorCode = "CANCELLED",
            errorMessage = "superseded_or_cancelled",
        )
        val kept = BackgroundPiRecoveryManager.applyAbortedBeforeStartRecord(newerCompleted, staleAborted)
        assertEquals("pi-new-5", kept.sessionId)
        assertEquals("completed", kept.status)

        // Matching sessionId DOES update when no newer session has replaced it.
        val matchingUpdated = BackgroundPiRecoveryManager.applyAbortedBeforeStartRecord(
            staleAborted.copy(status = "scheduled"),
            staleAborted,
        )
        assertEquals("pi-old-4", matchingUpdated.sessionId)
        assertEquals("cancelled", matchingUpdated.status)
    }

    @Test
    fun preCancelledEngineNeverOpensIsolateOrExecutesClicks() {
        val driverCreated = AtomicInteger(0)
        val gateway = object : HeadlessPiHostGateway {
            override fun executeLlmChat(requestId: String, payload: JsonObject): HostCallResult =
                throw AssertionError("Must not call LLM after pre-cancel")
            override fun cancelLlmChat(requestId: String): Boolean = false
            override fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                throw AssertionError("Must not capture after pre-cancel")
            override fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                throw AssertionError("Must not click after pre-cancel")
            override fun recordEvent(sessionId: String, runId: String, payload: JsonObject) {}
        }
        val engine = HeadlessPiStepEngine(
            driverFactory = {
                driverCreated.incrementAndGet()
                FakePiDriver(emptyList())
            },
            hostGateway = gateway,
        )
        engine.cancel("cancelled_before_execute")
        val res = engine.execute(buildJsonObject { put("runId", "run-pre"); put("sessionId", "pi-pre") })
        assertEquals("cancelled", res.status)
        assertEquals(0, driverCreated.get())
        assertEquals(0, res.actionsExecuted)
    }
}
