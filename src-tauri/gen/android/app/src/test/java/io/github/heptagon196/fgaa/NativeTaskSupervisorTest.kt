package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class NativeTaskSupervisorTest {
    @Test
    fun taskAcceptanceObserverLifecycleAndConnectionPreservationOnCompletion() {
        var now = 1_000L
        val supervisor = NativeTaskSupervisor(clockMs = { now }, runIdGenerator = { "run-001" })

        val serviceNotifications = mutableListOf<String>()
        val endedPreserveFlags = mutableListOf<Boolean>()
        val persistentServiceObserver = object : TaskSupervisorObserver {
            override fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {
                serviceNotifications.add(snapshot.notificationSummary("Connected and idle"))
            }

            override fun onTaskEnded(snapshot: SupervisedTaskSnapshot, preserveConnection: Boolean) {
                endedPreserveFlags.add(preserveConnection)
            }
        }
        supervisor.addPersistentObserver(persistentServiceObserver)
        assertEquals(listOf("Connected and idle"), serviceNotifications)

        // Task-scoped observer cannot attach before a task is accepted.
        val preAcceptObserver = object : TaskSupervisorObserver {}
        assertFalse(supervisor.registerTaskObserver(runEpoch = 1L, observer = preAcceptObserver))

        now = 2_000L
        val accepted = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 42L,
            taskLabel = "Battle",
            authorizedSessionEpoch = 100L,
            budget = TaskBudget(maxRuns = 5, remainingRuns = 5),
            initialPhase = "accepted",
            initialStepSummary = "Preparing battle",
        )
        assertEquals(1L, accepted.runEpoch)
        assertEquals("run-001", accepted.runId)
        assertEquals(SupervisedTaskState.ACCEPTED, accepted.state)
        assertTrue(accepted.authorizationValid)
        assertTrue(supervisor.canDispatchInput(sessionEpoch = 100L, runEpoch = 1L))

        val taskScopedUpdates = mutableListOf<SupervisedTaskState>()
        val taskScopedObserver = object : TaskSupervisorObserver {
            override fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {
                taskScopedUpdates.add(snapshot.state)
            }
        }
        assertTrue(supervisor.registerTaskObserver(runEpoch = accepted.runEpoch, observer = taskScopedObserver))
        assertEquals(2, supervisor.snapshot().activeObserverCount)

        now = 3_000L
        assertTrue(supervisor.markRunning(accepted.runEpoch, phase = "battle", stepSummary = "Wave 1 Turn 1"))
        assertTrue(
            supervisor.updateProgress(
                runEpoch = accepted.runEpoch,
                phase = "battle",
                stepSummary = "Wave 2 Turn 2",
                checkpoint = TaskCheckpoint(battleIndex = 1, wave = 2, turn = 2, stageLabel = "W2T2", detail = "NP ready"),
                budget = TaskBudget(maxRuns = 5, remainingRuns = 4),
            ),
        )
        assertEquals("Battle · battle — Wave 2 Turn 2", serviceNotifications.last())

        // Completion releases task-scoped observers while preserving the underlying connection service.
        now = 4_000L
        assertTrue(
            supervisor.completeTask(
                runEpoch = accepted.runEpoch,
                terminalState = SupervisedTaskState.COMPLETED,
                reason = "all_runs_finished",
                preserveConnection = true,
            ),
        )
        assertEquals(listOf(true), endedPreserveFlags)
        assertEquals("Connected and idle", serviceNotifications.last())
        assertEquals(1, supervisor.snapshot().activeObserverCount) // Only persistent connection observer remains
        assertEquals(SupervisedTaskState.COMPLETED, supervisor.snapshot().state)
        assertFalse(supervisor.snapshot().isBusy)
        assertEquals(listOf(SupervisedTaskState.ACCEPTED, SupervisedTaskState.RUNNING, SupervisedTaskState.RUNNING, SupervisedTaskState.COMPLETED), taskScopedUpdates)
    }

    @Test
    fun rapidStartStopRunEpochFencingPreventsOldTaskFromClobberingNewTask() {
        var now = 10_000L
        var counter = 0
        val supervisor = NativeTaskSupervisor(clockMs = { now }, runIdGenerator = { "run-${++counter}" })

        val first = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 1L,
            taskLabel = "FirstRun",
            authorizedSessionEpoch = 10L,
        )
        assertEquals(1L, first.runEpoch)
        assertTrue(supervisor.markRunning(first.runEpoch, phase = "running", stepSummary = "Step A"))

        val stopCalls = mutableListOf<Pair<String, String>>()
        supervisor.requestCancel(
            reason = "rapid_restart",
            expectedRunEpoch = first.runEpoch,
            onNativeCancel = { inst, runId -> stopCalls.add(inst to runId) },
        )
        assertEquals(listOf("inst-1" to "run-1"), stopCalls)
        assertTrue(supervisor.completeTask(first.runEpoch, SupervisedTaskState.STOPPED, reason = "rapid_restart"))

        // Immediately accept second task.
        now = 11_000L
        val second = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 2L,
            taskLabel = "SecondRun",
            authorizedSessionEpoch = 11L,
        )
        assertEquals(2L, second.runEpoch)
        assertEquals("run-2", second.runId)
        assertTrue(supervisor.markRunning(second.runEpoch, phase = "running", stepSummary = "Step B"))

        // Late callbacks from runEpoch 1 MUST be completely ignored.
        assertFalse(supervisor.updateProgress(first.runEpoch, phase = "stale", stepSummary = "Old step"))
        assertFalse(supervisor.completeTask(first.runEpoch, SupervisedTaskState.FAILED, reason = "stale_failure"))
        assertFalse(supervisor.registerTaskObserver(first.runEpoch, object : TaskSupervisorObserver {}))
        val ignoredCancel = supervisor.requestCancel(
            reason = "stale_cancel",
            expectedRunEpoch = first.runEpoch,
            onNativeCancel = { inst, runId -> stopCalls.add(inst to runId) },
        )
        assertEquals(1, stopCalls.size) // No extra cancel fired for run-2
        assertFalse(ignoredCancel.cancelRequested)

        // Second task remains untouched and healthy.
        val current = supervisor.snapshot()
        assertEquals(2L, current.runEpoch)
        assertEquals("run-2", current.runId)
        assertEquals(SupervisedTaskState.RUNNING, current.state)
        assertEquals("Step B", current.stepSummary)
        assertTrue(supervisor.canDispatchInput(sessionEpoch = 11L, runEpoch = 2L))
        assertFalse(supervisor.canDispatchInput(sessionEpoch = 10L, runEpoch = 1L))
    }

    @Test
    fun activityDestroySurvivalAndRecreationRestoresSameRunIdWithoutDuplicateActions() {
        var now = 20_000L
        val supervisor = NativeTaskSupervisor(clockMs = { now }, runIdGenerator = { "run-survive" })

        val accepted = supervisor.acceptTask(
            instanceId = "inst-main",
            nativeTaskId = 99L,
            taskLabel = "FreeQuest",
            authorizedSessionEpoch = 55L,
            budget = TaskBudget(maxRuns = 10, maxActions = 200, remainingRuns = 8, remainingActions = 150),
        )
        assertTrue(supervisor.markRunning(accepted.runEpoch, phase = "battle", stepSummary = "Battle 2 Wave 3"))
        assertTrue(
            supervisor.updateProgress(
                runEpoch = accepted.runEpoch,
                checkpoint = TaskCheckpoint(battleIndex = 2, wave = 3, turn = 3, stageLabel = "W3T3", detail = "NP chain"),
            ),
        )

        // Simulate MainActivity destroy (clearing UI subscriber / appWebView = null) while task keeps running.
        val uiObserver = object : TaskSupervisorObserver {}
        supervisor.addPersistentObserver(uiObserver)
        supervisor.removePersistentObserver(uiObserver)

        // Background progress continues without any Activity or WebView.
        now = 25_000L
        assertTrue(
            supervisor.updateProgress(
                runEpoch = accepted.runEpoch,
                phase = "settlement",
                stepSummary = "Bond screen",
                checkpoint = TaskCheckpoint(battleIndex = 2, wave = 3, turn = 3, stageLabel = "settlement", detail = "Bond"),
            ),
        )

        // Recreated MainActivity queries restoreRecoverySnapshot() — sees exact same runId/epoch/checkpoint, 0 duplicate runs.
        val restored = supervisor.restoreRecoverySnapshot()
        assertEquals("run-survive", restored.runId)
        assertEquals(1L, restored.runEpoch)
        assertEquals(SupervisedTaskState.RUNNING, restored.state)
        assertEquals("settlement", restored.phase)
        assertEquals("Bond screen", restored.stepSummary)
        assertEquals("settlement", restored.checkpoint.stageLabel)
        assertEquals(8, restored.budget.remainingRuns)

        val json = restored.toJson()
        assertEquals("run-survive", json["runId"]!!.jsonPrimitive.content)
        assertEquals(1L, json["runEpoch"]!!.jsonPrimitive.long)
        assertEquals("RUNNING", json["state"]!!.jsonPrimitive.content)
        assertTrue(json["busy"]!!.jsonPrimitive.boolean)
        assertEquals(3, json["checkpoint"]!!.jsonObject["wave"]!!.jsonPrimitive.int)
    }

    @Test
    fun notificationDirectStopBypassesWebViewAndUpdatesNotificationSummary() {
        val supervisor = NativeTaskSupervisor(clockMs = { 30_000L }, runIdGenerator = { "run-stop-direct" })
        val summaries = mutableListOf<String>()
        supervisor.addPersistentObserver(object : TaskSupervisorObserver {
            override fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {
                summaries.add(snapshot.notificationSummary("Virtual display ready"))
            }
        })

        val accepted = supervisor.acceptTask(
            instanceId = "inst-vd",
            nativeTaskId = 7L,
            taskLabel = "AutoBattle",
            authorizedSessionEpoch = 77L,
        )
        supervisor.markRunning(accepted.runEpoch, phase = "battle", stepSummary = "Wave 1")

        // No Activity / WebView attached; notification "stop-task" invokes native cancel directly.
        var cancelledInstance: String? = null
        var cancelledRunId: String? = null
        val afterCancel = supervisor.requestCancel(
            reason = "notification_stop_task",
            onNativeCancel = { inst, runId ->
                cancelledInstance = inst
                cancelledRunId = runId
            },
        )
        assertEquals("inst-vd", cancelledInstance)
        assertEquals("run-stop-direct", cancelledRunId)
        assertTrue(afterCancel.cancelRequested)
        assertEquals("notification_stop_task", afterCancel.cancelReason)
        assertTrue(summaries.last().contains("[stopping]"))

        // Once native loop exits, notification restores idle description cleanly.
        assertTrue(supervisor.completeTask(accepted.runEpoch, SupervisedTaskState.STOPPED, preserveConnection = true))
        assertEquals("Virtual display ready", summaries.last())
        assertEquals("notification_stop_task", supervisor.snapshot().lastStopReason)
    }

    @Test
    fun captureLossAndPermissionRevocationFenceInputInvalidateAuthAndPreventSilentReuse() {
        var now = 40_000L
        val supervisor = NativeTaskSupervisor(clockMs = { now }, runIdGenerator = { "run-fault" })

        val accepted = supervisor.acceptTask(
            instanceId = "inst-local",
            nativeTaskId = 88L,
            taskLabel = "DailyQuest",
            authorizedSessionEpoch = 200L,
        )
        supervisor.markRunning(accepted.runEpoch, phase = "battle", stepSummary = "Wave 2")
        supervisor.updateProgress(
            runEpoch = accepted.runEpoch,
            checkpoint = TaskCheckpoint(battleIndex = 1, wave = 2, turn = 1, stageLabel = "W2T1"),
        )
        assertTrue(supervisor.canDispatchInput(sessionEpoch = 200L, runEpoch = accepted.runEpoch))

        var fenceCalled = false
        var nativeCancelCalled = false
        now = 45_000L
        val faultSnap = supervisor.onCaptureOrPermissionLost(
            cause = "Shizuku permission revoked",
            recoveryNote = "Capture permission lost mid-battle",
            invalidateAuthEpoch = true,
            onFenceInput = { fenceCalled = true },
            onNativeCancel = { _, _ -> nativeCancelCalled = true },
        )

        assertTrue(fenceCalled)
        assertTrue(nativeCancelCalled)
        assertTrue(faultSnap.inputFenced)
        assertFalse(faultSnap.authorizationValid)
        assertEquals(0L, faultSnap.authorizedSessionEpoch)
        assertTrue(faultSnap.cancelRequested)
        assertTrue(faultSnap.pendingRecoveryNote.contains("Capture permission lost mid-battle"))
        assertTrue(faultSnap.pendingRecoveryNote.contains("run-fault"))
        assertTrue(faultSnap.pendingRecoveryNote.contains("W2T1"))
        assertFalse(supervisor.canDispatchInput(sessionEpoch = 200L, runEpoch = accepted.runEpoch))
        assertTrue(supervisor.isAuthEpochRevoked(200L))

        // Task terminates cleanly after fault while retaining pendingRecoveryNote and revoked auth.
        assertTrue(supervisor.completeTask(accepted.runEpoch, SupervisedTaskState.STOPPED, reason = "Shizuku permission revoked"))
        val recovered = supervisor.restoreRecoverySnapshot()
        assertEquals(SupervisedTaskState.STOPPED, recovered.state)
        assertTrue(recovered.pendingRecoveryNote.contains("Capture permission lost mid-battle"))
        assertFalse(recovered.authorizationValid)
        assertTrue(recovered.inputFenced)

        // Attempting to silently reuse revoked authorizedSessionEpoch 200 MUST be rejected!
        try {
            supervisor.acceptTask(
                instanceId = "inst-local",
                nativeTaskId = 89L,
                taskLabel = "RetryWithOldAuth",
                authorizedSessionEpoch = 200L,
            )
            fail("Expected revoked authorizedSessionEpoch reuse to throw IllegalStateException")
        } catch (expected: IllegalStateException) {
            assertTrue(expected.message!!.contains("revoked"))
        }

        // Clearing pending recovery note acknowledges it without restoring revoked auth.
        val cleared = supervisor.clearPendingRecoveryNote()
        assertEquals("", cleared.pendingRecoveryNote)
        assertFalse(cleared.authorizationValid)
        assertFalse(supervisor.canDispatchInput(sessionEpoch = 200L))

        // Only a brand-new authorization epoch (201L) after fresh user consent is accepted.
        val fresh = supervisor.acceptTask(
            instanceId = "inst-local",
            nativeTaskId = 90L,
            taskLabel = "FreshRun",
            authorizedSessionEpoch = 201L,
        )
        assertEquals(2L, fresh.runEpoch)
        assertTrue(fresh.authorizationValid)
        assertFalse(fresh.inputFenced)
        assertTrue(supervisor.canDispatchInput(sessionEpoch = 201L, runEpoch = fresh.runEpoch))
    }

    @Test
    fun completeTaskIsIdempotentForSameEpochAndDoesNotDoubleNotifyOrOverwriteState() {
        val supervisor = NativeTaskSupervisor(clockMs = { 50_000L }, runIdGenerator = { "run-idem" })
        var endedCount = 0
        supervisor.addPersistentObserver(object : TaskSupervisorObserver {
            override fun onTaskEnded(snapshot: SupervisedTaskSnapshot, preserveConnection: Boolean) {
                endedCount++
            }
        })

        val accepted = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 10L,
            taskLabel = "Battle",
            authorizedSessionEpoch = 300L,
        )
        assertTrue(supervisor.completeTask(accepted.runEpoch, SupervisedTaskState.COMPLETED, reason = "run_limit"))
        assertEquals(1, endedCount)
        assertEquals(SupervisedTaskState.COMPLETED, supervisor.snapshot().state)
        assertEquals("run_limit", supervisor.snapshot().lastStopReason)

        // Second completeTask on the same epoch MUST return false, keep COMPLETED, and not fire onTaskEnded again.
        assertFalse(supervisor.completeTask(accepted.runEpoch, SupervisedTaskState.FAILED, reason = "late_error"))
        assertEquals(1, endedCount)
        assertEquals(SupervisedTaskState.COMPLETED, supervisor.snapshot().state)
        assertEquals("run_limit", supervisor.snapshot().lastStopReason)
    }

    @Test
    fun eventAdapterParsesLauncherBudgetRealTaskEventsScriptOutcomeReasonAndNullSafeShapes() {
        val parsed = NativeTaskEventAdapter.parseRunParameters(
            parameter = """{"mode":"Battle","launcher":{"should_limit_runs":true,"limit_runs":5}}""",
            node = "FGAA_RUN",
            name = "FGAA_RUN",
        )
        assertFalse(parsed.isDetection)
        assertEquals("Battle", parsed.taskLabel)
        assertEquals(5, parsed.budget.maxRuns)
        assertEquals(5, parsed.budget.remainingRuns)

        // When should_limit_runs is false, launcher limit is not enforced.
        val unlimited = NativeTaskEventAdapter.parseRunParameters(
            parameter = """{"mode":"Battle","launcher":{"should_limit_runs":false,"limit_runs":5}}""",
            node = "FGAA_RUN",
            name = "FGAA_RUN",
        )
        assertEquals(null, unlimited.budget.maxRuns)

        // Malformed/non-object parameters never throw.
        val malformed = NativeTaskEventAdapter.parseRunParameters("[]", "FallbackNode", "FallbackName")
        assertEquals("FallbackNode", malformed.taskLabel)
        assertEquals(null, malformed.budget.maxRuns)

        val supervisor = NativeTaskSupervisor(clockMs = { 60_000L }, runIdGenerator = { "run-events" })
        val accepted = supervisor.acceptTask(
            instanceId = "inst-1",
            nativeTaskId = 55L,
            taskLabel = parsed.taskLabel,
            authorizedSessionEpoch = 400L,
            budget = parsed.budget,
        )
        supervisor.markRunning(accepted.runEpoch, phase = "running", stepSummary = "Battle")

        // Real TaskEvents: BetweenRuns updates battleIndex + remainingRuns + notification text.
        NativeTaskEventAdapter.applyEvent(
            supervisor,
            accepted.runEpoch,
            buildJsonObject {
                put("event", "notify")
                put("payload", buildJsonObject {
                    put("code", "BetweenRuns")
                    put("runs", 2)
                    put("refills", 0)
                    put("ceDrops", 1)
                })
            },
        )
        assertEquals(2, supervisor.snapshot().checkpoint.battleIndex)
        assertEquals(3, supervisor.snapshot().budget.remainingRuns)
        assertEquals("Battle · battle — Run 2/5", supervisor.snapshot().notificationSummary("Idle"))

        // Real TaskEvents: ConditionalBattlePaused updates wave/turn/attention summary.
        NativeTaskEventAdapter.applyEvent(
            supervisor,
            accepted.runEpoch,
            buildJsonObject {
                put("event", "log")
                put("payload", buildJsonObject {
                    put("code", "ConditionalBattlePaused")
                    put("wave", 3)
                    put("turn", 2)
                    put("reason", "unknown_card_color")
                })
            },
        )
        assertEquals(3, supervisor.snapshot().checkpoint.wave)
        assertEquals(2, supervisor.snapshot().checkpoint.turn)
        assertEquals("attention", supervisor.snapshot().phase)
        assertTrue(supervisor.snapshot().stepSummary.contains("W3T2"))

        // Real TaskEvents: NavigationClick & ExtendedSupportClick & ClickingNPs.
        NativeTaskEventAdapter.applyEvent(
            supervisor,
            accepted.runEpoch,
            buildJsonObject {
                put("event", "log")
                put("payload", buildJsonObject {
                    put("code", "NavigationClick")
                    put("evidence", "spot=X-A")
                })
            },
        )
        assertEquals("navigation", supervisor.snapshot().phase)
        assertEquals("spot=X-A", supervisor.snapshot().stepSummary)

        // Null / non-object payload fields never throw.
        NativeTaskEventAdapter.applyEvent(
            supervisor,
            accepted.runEpoch,
            buildJsonObject {
                put("event", "log")
                put("payload", JsonNull)
            },
        )

        // Real ScriptOutcome finished event with payload.reason (and empty details) populates lastStopReason cleanly.
        val finished = NativeTaskEventAdapter.applyEvent(
            supervisor,
            accepted.runEpoch,
            buildJsonObject {
                put("event", "finished")
                put("payload", buildJsonObject {
                    put("status", "completed")
                    put("reason", "run_limit")
                    put("details", buildJsonObject { put("count", 5) })
                })
            },
        )
        assertTrue(finished.finalized)
        assertEquals("completed", finished.lastTaskPhase)
        assertEquals("run_limit", finished.lastStopReason)
        assertEquals(SupervisedTaskState.COMPLETED, supervisor.snapshot().state)
        assertEquals("run_limit", supervisor.snapshot().lastStopReason)
    }
}
