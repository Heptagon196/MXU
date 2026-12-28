package io.github.heptagon196.fgaa

import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** Lifecycle state of a supervised Android automation run. */
enum class SupervisedTaskState {
    IDLE,
    ACCEPTED,
    RUNNING,
    PAUSED,
    COMPLETED,
    ATTENTION,
    FAILED,
    STOPPED,
    ;

    val isBusy: Boolean
        get() = this == ACCEPTED || this == RUNNING || this == PAUSED

    val isTerminal: Boolean
        get() = this == COMPLETED || this == ATTENTION || this == FAILED || this == STOPPED
}

/** Optional run/action budget tracked natively by [NativeTaskSupervisor]. */
data class TaskBudget(
    val maxRuns: Int? = null,
    val maxActions: Int? = null,
    val remainingRuns: Int? = null,
    val remainingActions: Int? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        if (maxRuns != null) put("maxRuns", maxRuns) else put("maxRuns", JsonNull)
        if (maxActions != null) put("maxActions", maxActions) else put("maxActions", JsonNull)
        if (remainingRuns != null) put("remainingRuns", remainingRuns) else put("remainingRuns", JsonNull)
        if (remainingActions != null) put("remainingActions", remainingActions) else put("remainingActions", JsonNull)
    }
}

/** Last observed progress checkpoint retained across Activity destroy/recreate. */
data class TaskCheckpoint(
    val battleIndex: Int = 0,
    val wave: Int = 0,
    val turn: Int = 0,
    val stageLabel: String = "",
    val detail: String = "",
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("battleIndex", battleIndex)
        put("wave", wave)
        put("turn", turn)
        put("stageLabel", stageLabel)
        put("detail", detail)
    }
}

/** Immutable snapshot exposed to foreground services, Activity UI recovery, and Rust/Tauri IPC. */
data class SupervisedTaskSnapshot(
    val runEpoch: Long = 0L,
    val runId: String = "",
    val instanceId: String = "",
    val nativeTaskId: Long = 0L,
    val taskLabel: String = "",
    val phase: String = "idle",
    val stepSummary: String = "",
    val checkpoint: TaskCheckpoint = TaskCheckpoint(),
    val authorizedSessionEpoch: Long = 0L,
    val authorizationValid: Boolean = false,
    val inputFenced: Boolean = false,
    val budget: TaskBudget = TaskBudget(),
    val startedAtMs: Long = 0L,
    val updatedAtMs: Long = 0L,
    val state: SupervisedTaskState = SupervisedTaskState.IDLE,
    val cancelRequested: Boolean = false,
    val cancelReason: String = "",
    val pendingRecoveryNote: String = "",
    val lastStopReason: String = "",
    val activeObserverCount: Int = 0,
) {
    val isBusy: Boolean
        get() = state.isBusy

    /**
     * Produces the foreground notification text for [LocalCaptureService] / [VirtualSessionService].
     * Busy tasks surface live phase/step progress; non-busy states cleanly restore [idleDescription].
     */
    fun notificationSummary(idleDescription: String): String {
        if (!state.isBusy) return idleDescription
        val label = taskLabel.ifBlank { phase }
        val base = when {
            stepSummary.isNotBlank() && stepSummary != label -> "$label · $phase — $stepSummary"
            phase.isNotBlank() && phase != label -> "$label · $phase"
            else -> label
        }
        return if (cancelRequested) "$base [stopping]" else base
    }

    fun toJson(): JsonObject = buildJsonObject {
        put("runEpoch", runEpoch)
        put("runId", runId)
        put("instanceId", instanceId)
        put("nativeTaskId", nativeTaskId)
        put("taskLabel", taskLabel)
        put("phase", phase)
        put("stepSummary", stepSummary)
        put("checkpoint", checkpoint.toJson())
        put("authorizedSessionEpoch", authorizedSessionEpoch)
        put("authorizationValid", authorizationValid)
        put("inputFenced", inputFenced)
        put("budget", budget.toJson())
        put("startedAtMs", startedAtMs)
        put("updatedAtMs", updatedAtMs)
        put("state", state.name)
        put("busy", isBusy)
        put("cancelRequested", cancelRequested)
        put("cancelReason", cancelReason)
        put("pendingRecoveryNote", pendingRecoveryNote)
        put("lastStopReason", lastStopReason)
        put("activeObserverCount", activeObserverCount)
    }
}

/** Observer subscribed to [NativeTaskSupervisor] lifecycle and progress transitions. */
interface TaskSupervisorObserver {
    fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {}
    fun onTaskAccepted(snapshot: SupervisedTaskSnapshot) {}
    fun onTaskEnded(snapshot: SupervisedTaskSnapshot, preserveConnection: Boolean) {}
}

/**
 * Process-wide, WebView-independent task supervisor (docs/phase3-android-runtime.md#pi-runtime).
 *
 * - Owns `runId`, progress, checkpoint, authorization epoch, budget, cancel signal, and recovery note.
 * - Uses strict monotonic `runEpoch` fencing so stale callbacks from an older task can never tear
 *   down or clobber a newly accepted task during rapid start/stop sequences.
 * - Releases task-scoped observers on completion while preserving the underlying connection service.
 * - Immediately fences input and invalidates `authorizedSessionEpoch` on capture/permission/service
 *   loss so a restarted session can restore the record without silently reusing revoked authorization.
 */
class NativeTaskSupervisor(
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val runIdGenerator: () -> String = { "run-${UUID.randomUUID().toString().take(8)}" },
) {
    private val lock = Any()
    private val persistentObservers = CopyOnWriteArrayList<TaskSupervisorObserver>()
    private val taskScopedObservers = mutableListOf<Pair<Long, TaskSupervisorObserver>>()
    private val revokedAuthEpochs = mutableSetOf<Long>()

    private var currentRunEpoch = 0L
    private var current = SupervisedTaskSnapshot()

    fun snapshot(): SupervisedTaskSnapshot = synchronized(lock) {
        current.copy(activeObserverCount = persistentObservers.size + taskScopedObservers.size)
    }

    /**
     * Read-only recovery query used when `MainActivity` is recreated after destruction.
     * Never starts or duplicates any task action.
     */
    fun restoreRecoverySnapshot(): SupervisedTaskSnapshot = snapshot()

    fun addPersistentObserver(observer: TaskSupervisorObserver, emitCurrent: Boolean = true) {
        val snap = synchronized(lock) {
            if (!persistentObservers.contains(observer)) {
                persistentObservers.add(observer)
            }
            current.copy(activeObserverCount = persistentObservers.size + taskScopedObservers.size)
        }
        if (emitCurrent) {
            runCatching { observer.onSnapshotChanged(snap) }
        }
    }

    fun removePersistentObserver(observer: TaskSupervisorObserver) {
        synchronized(lock) {
            persistentObservers.remove(observer)
        }
    }

    /**
     * Registers a task-scoped observer bound to [runEpoch] after task acceptance.
     * Rejected if [runEpoch] is stale or the task is no longer busy.
     */
    fun registerTaskObserver(runEpoch: Long, observer: TaskSupervisorObserver): Boolean {
        val snap = synchronized(lock) {
            if (runEpoch != currentRunEpoch || !current.state.isBusy) {
                return false
            }
            taskScopedObservers.add(runEpoch to observer)
            current.copy(activeObserverCount = persistentObservers.size + taskScopedObservers.size)
        }
        runCatching { observer.onSnapshotChanged(snap) }
        return true
    }

    fun acceptTask(
        instanceId: String,
        nativeTaskId: Long,
        taskLabel: String,
        authorizedSessionEpoch: Long,
        budget: TaskBudget = TaskBudget(),
        initialPhase: String = "accepted",
        initialStepSummary: String = "",
        requestedRunId: String? = null,
    ): SupervisedTaskSnapshot {
        require(authorizedSessionEpoch > 0L) {
            "Task acceptance requires a positive authorizedSessionEpoch"
        }
        val (snap, listeners) = synchronized(lock) {
            check(!revokedAuthEpochs.contains(authorizedSessionEpoch)) {
                "Cannot reuse revoked authorization session epoch $authorizedSessionEpoch"
            }
            check(!current.state.isBusy) {
                "Another supervised task (${current.runId}) is still active"
            }
            // Clear any leftover observers from older epochs before accepting the new run.
            taskScopedObservers.clear()
            val now = clockMs()
            val nextEpoch = ++currentRunEpoch
            val runId = requestedRunId?.takeIf { it.isNotBlank() } ?: runIdGenerator()
            current = SupervisedTaskSnapshot(
                runEpoch = nextEpoch,
                runId = runId,
                instanceId = instanceId,
                nativeTaskId = nativeTaskId,
                taskLabel = taskLabel.ifBlank { "FGAA Task" },
                phase = initialPhase.ifBlank { "accepted" },
                stepSummary = initialStepSummary,
                checkpoint = TaskCheckpoint(),
                authorizedSessionEpoch = authorizedSessionEpoch,
                authorizationValid = true,
                inputFenced = false,
                budget = budget,
                startedAtMs = now,
                updatedAtMs = now,
                state = SupervisedTaskState.ACCEPTED,
                cancelRequested = false,
                cancelReason = "",
                pendingRecoveryNote = "",
                lastStopReason = "",
                activeObserverCount = persistentObservers.size,
            )
            current to persistentObservers.toList()
        }
        listeners.forEach { observer ->
            runCatching { observer.onTaskAccepted(snap) }
            runCatching { observer.onSnapshotChanged(snap) }
        }
        return snap
    }

    fun markRunning(
        runEpoch: Long,
        phase: String = "running",
        stepSummary: String = "",
    ): Boolean {
        val (snap, listeners) = synchronized(lock) {
            if (runEpoch != currentRunEpoch || !current.state.isBusy) return false
            val now = clockMs()
            current = current.copy(
                state = SupervisedTaskState.RUNNING,
                phase = phase.ifBlank { "running" },
                stepSummary = stepSummary.ifBlank { current.stepSummary },
                updatedAtMs = now,
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            current to snapshotObserversLocked()
        }
        dispatchSnapshot(listeners, snap)
        return true
    }

    fun updateProgress(
        runEpoch: Long,
        phase: String? = null,
        stepSummary: String? = null,
        checkpoint: TaskCheckpoint? = null,
        budget: TaskBudget? = null,
        paused: Boolean? = null,
    ): Boolean {
        val (snap, listeners) = synchronized(lock) {
            if (runEpoch != currentRunEpoch || !current.state.isBusy) return false
            val nextState = when (paused) {
                true -> SupervisedTaskState.PAUSED
                false -> SupervisedTaskState.RUNNING
                null -> if (current.state == SupervisedTaskState.ACCEPTED) SupervisedTaskState.RUNNING else current.state
            }
            val now = clockMs()
            current = current.copy(
                state = nextState,
                phase = phase?.takeIf { it.isNotBlank() } ?: current.phase,
                stepSummary = stepSummary ?: current.stepSummary,
                checkpoint = checkpoint ?: current.checkpoint,
                budget = budget ?: current.budget,
                updatedAtMs = now,
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            current to snapshotObserversLocked()
        }
        dispatchSnapshot(listeners, snap)
        return true
    }

    /**
     * Direct native cancel path (used by foreground notification `stop-task` and Rust/Tauri IPC).
     * Never depends on `appWebView`.
     */
    fun requestCancel(
        reason: String = "user_requested",
        expectedRunEpoch: Long? = null,
        onNativeCancel: ((instanceId: String, runId: String) -> Unit)? = null,
    ): SupervisedTaskSnapshot {
        var dispatchCancelTarget: Pair<String, String>? = null
        val (snap, listeners) = synchronized(lock) {
            if (expectedRunEpoch != null && expectedRunEpoch != currentRunEpoch) {
                return current.copy(activeObserverCount = persistentObservers.size + taskScopedObservers.size)
            }
            if (!current.state.isBusy) {
                return current.copy(activeObserverCount = persistentObservers.size + taskScopedObservers.size)
            }
            val now = clockMs()
            val sanitizedReason = reason.ifBlank { "user_requested" }
            current = current.copy(
                cancelRequested = true,
                cancelReason = sanitizedReason,
                updatedAtMs = now,
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            dispatchCancelTarget = current.instanceId to current.runId
            current to snapshotObserversLocked()
        }
        dispatchSnapshot(listeners, snap)
        dispatchCancelTarget?.let { (instanceId, runId) ->
            onNativeCancel?.let { callback -> runCatching { callback(instanceId, runId) } }
        }
        return snap
    }

    /**
     * Finalizes [runEpoch]. Stale completions for an older epoch are ignored so rapid start/stop
     * never tears down or clobbers a newly accepted run. Releases task-scoped observers while
     * leaving persistent connection observers alive when [preserveConnection] is true.
     */
    fun completeTask(
        runEpoch: Long,
        terminalState: SupervisedTaskState,
        reason: String = "",
        stepSummary: String? = null,
        preserveConnection: Boolean = true,
    ): Boolean {
        require(terminalState.isTerminal) { "completeTask requires a terminal state, got $terminalState" }
        val (snap, listeners) = synchronized(lock) {
            if (runEpoch != currentRunEpoch || !current.state.isBusy) return false
            val allListeners = snapshotObserversLocked()
            taskScopedObservers.removeAll { it.first <= runEpoch }
            val now = clockMs()
            val effectiveReason = reason.ifBlank {
                if (current.cancelRequested) current.cancelReason else ""
            }
            current = current.copy(
                state = terminalState,
                phase = terminalState.name.lowercase(),
                stepSummary = stepSummary ?: current.stepSummary,
                cancelRequested = false,
                lastStopReason = effectiveReason,
                updatedAtMs = now,
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            current to allListeners
        }
        listeners.forEach { observer ->
            runCatching { observer.onTaskEnded(snap, preserveConnection) }
            runCatching { observer.onSnapshotChanged(snap) }
        }
        return true
    }

    /**
     * Triggered when screen capture stops, Shizuku/Accessibility permission is revoked, or the
     * display service dies. Immediately fences further input, invalidates `authorizedSessionEpoch`
     * so old auth can never be silently reused, records `pendingRecoveryNote`, and invokes native
     * cancel if a task is busy.
     */
    fun onCaptureOrPermissionLost(
        cause: String,
        recoveryNote: String,
        invalidateAuthEpoch: Boolean = true,
        onFenceInput: (() -> Unit)? = null,
        onNativeCancel: ((instanceId: String, runId: String) -> Unit)? = null,
    ): SupervisedTaskSnapshot {
        var cancelTarget: Pair<String, String>? = null
        val (snap, listeners) = synchronized(lock) {
            val now = clockMs()
            val priorAuthEpoch = current.authorizedSessionEpoch
            if (invalidateAuthEpoch && priorAuthEpoch > 0L) {
                revokedAuthEpochs.add(priorAuthEpoch)
            }
            val contextualNote = buildString {
                append(recoveryNote.ifBlank { cause })
                if (current.runId.isNotBlank() && current.state.isBusy) {
                    append(" [run=")
                    append(current.runId)
                    append(", phase=")
                    append(current.phase)
                    if (current.checkpoint.stageLabel.isNotBlank() || current.checkpoint.turn > 0) {
                        append(", checkpoint=")
                        append(current.checkpoint.stageLabel.ifBlank { "W${current.checkpoint.wave}T${current.checkpoint.turn}" })
                    }
                    append("]")
                }
            }
            val wasBusy = current.state.isBusy
            current = current.copy(
                authorizedSessionEpoch = if (invalidateAuthEpoch) 0L else current.authorizedSessionEpoch,
                authorizationValid = if (invalidateAuthEpoch) false else current.authorizationValid,
                inputFenced = true,
                cancelRequested = if (wasBusy) true else current.cancelRequested,
                cancelReason = if (wasBusy) cause.ifBlank { "capture_or_permission_lost" } else current.cancelReason,
                pendingRecoveryNote = contextualNote,
                lastStopReason = if (wasBusy) cause.ifBlank { current.lastStopReason } else current.lastStopReason,
                updatedAtMs = now,
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            if (wasBusy) {
                cancelTarget = current.instanceId to current.runId
            }
            current to snapshotObserversLocked()
        }
        onFenceInput?.let { runCatching { it() } }
        dispatchSnapshot(listeners, snap)
        cancelTarget?.let { (instanceId, runId) ->
            onNativeCancel?.let { callback -> runCatching { callback(instanceId, runId) } }
        }
        return snap
    }

    /** Returns true only while input is not fenced and [sessionEpoch] matches the active valid authorization. */
    fun canDispatchInput(sessionEpoch: Long, runEpoch: Long? = null): Boolean = synchronized(lock) {
        if (current.inputFenced || !current.authorizationValid) return false
        if (sessionEpoch <= 0L || sessionEpoch != current.authorizedSessionEpoch) return false
        if (revokedAuthEpochs.contains(sessionEpoch)) return false
        if (runEpoch != null && runEpoch != currentRunEpoch) return false
        true
    }

    fun isAuthEpochRevoked(sessionEpoch: Long): Boolean = synchronized(lock) {
        revokedAuthEpochs.contains(sessionEpoch)
    }

    /** Clears [SupervisedTaskSnapshot.pendingRecoveryNote] after user/UI acknowledges it without restoring revoked auth. */
    fun clearPendingRecoveryNote(): SupervisedTaskSnapshot {
        val (snap, listeners) = synchronized(lock) {
            current = current.copy(
                pendingRecoveryNote = "",
                updatedAtMs = clockMs(),
                activeObserverCount = persistentObservers.size + taskScopedObservers.size,
            )
            current to snapshotObserversLocked()
        }
        dispatchSnapshot(listeners, snap)
        return snap
    }

    private fun snapshotObserversLocked(): List<TaskSupervisorObserver> =
        persistentObservers.toList() + taskScopedObservers.map { it.second }

    private fun dispatchSnapshot(listeners: List<TaskSupervisorObserver>, snapshot: SupervisedTaskSnapshot) {
        listeners.forEach { observer ->
            runCatching { observer.onSnapshotChanged(snapshot) }
        }
    }
}

/** Parsed run metadata extracted safely from `FGAA_RUN` JSON parameters. */
internal data class ParsedRunParameters(
    val isDetection: Boolean,
    val taskLabel: String,
    val budget: TaskBudget,
    val isSkipStory: Boolean = false,
)

/** Result of feeding a host [TaskEvents] JSON object into [NativeTaskSupervisor]. */
internal data class AppliedTaskEvent(
    val eventName: String,
    val finalized: Boolean = false,
    val lastTaskPhase: String? = null,
    val lastStopReason: String? = null,
    val pausedState: Boolean? = null,
)

/**
 * Pure, null-safe adapter mapping FGAA `custom_action_param`, `TaskEvents`, and `ScriptOutcome`
 * JSON payloads into [NativeTaskSupervisor] budget, checkpoint, and terminal state updates.
 */
internal object NativeTaskEventAdapter {
    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

    private fun JsonObject.int(key: String): Int? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull

    private fun JsonObject.obj(key: String): JsonObject? =
        this[key] as? JsonObject

    fun parseRunParameters(parameter: String, node: String, name: String): ParsedRunParameters {
        val root = runCatching { Json.parseToJsonElement(parameter) as? JsonObject }.getOrNull()
        val mode = root?.str("mode")
        val isDetection = mode == "Detect"
        val isSkipStory = mode == "SkipStory"
        val taskLabel = mode ?: node.ifBlank { name.ifBlank { "FGAA_RUN" } }
        val launcher = root?.obj("launcher")
        val launcherLimit = if (launcher?.bool("should_limit_runs") == true) {
            launcher.int("limit_runs")?.takeIf { it > 0 }
        } else {
            null
        }
        val legacyBattleLimit = root?.obj("battleConfig")?.int("autoskill_repeat_count")?.takeIf { it > 0 }
        val maxRuns = launcherLimit ?: legacyBattleLimit
        return ParsedRunParameters(
            isDetection = isDetection,
            taskLabel = taskLabel,
            budget = TaskBudget(maxRuns = maxRuns, remainingRuns = maxRuns),
            isSkipStory = isSkipStory,
        )
    }

    fun applyEvent(
        supervisor: NativeTaskSupervisor,
        runEpoch: Long,
        event: JsonObject,
    ): AppliedTaskEvent {
        val eventName = event.str("event").orEmpty()
        val payload = event.obj("payload")

        if (eventName == "finished") {
            val status = payload?.str("status").orEmpty()
            val detailMessage = payload?.obj("details")?.str("message")
            val outcomeReason = payload?.str("reason")
            val rawReason = detailMessage ?: outcomeReason.orEmpty()
            val sanitizedReason = DiagnosticsSanitizer.sanitizeText(rawReason)
            val phase = status.ifEmpty { "finished" }
            val terminalState = when (status.lowercase()) {
                "completed", "success" -> SupervisedTaskState.COMPLETED
                "attention", "paused_attention" -> SupervisedTaskState.ATTENTION
                "stopped", "cancelled", "canceled" -> SupervisedTaskState.STOPPED
                else -> if (supervisor.snapshot().cancelRequested) {
                    SupervisedTaskState.STOPPED
                } else {
                    SupervisedTaskState.FAILED
                }
            }
            val finalized = supervisor.completeTask(
                runEpoch = runEpoch,
                terminalState = terminalState,
                reason = sanitizedReason,
                preserveConnection = true,
            )
            return AppliedTaskEvent(
                eventName = eventName,
                finalized = finalized,
                lastTaskPhase = phase,
                lastStopReason = sanitizedReason,
            )
        }

        if (eventName == "runState") {
            val stateText = payload?.str("state").orEmpty()
            val isPaused = stateText == "paused"
            supervisor.updateProgress(
                runEpoch = runEpoch,
                phase = stateText.ifEmpty { null },
                stepSummary = payload?.str("step") ?: payload?.str("message"),
                paused = isPaused,
            )
            return AppliedTaskEvent(
                eventName = eventName,
                lastTaskPhase = stateText.ifEmpty { null },
                pausedState = isPaused,
            )
        }

        if ((eventName == "notify" || eventName == "log") && payload != null) {
            val code = payload.str("code").orEmpty()
            val snap = supervisor.snapshot()
            val prev = snap.checkpoint
            val prevBudget = snap.budget

            when (code) {
                "BetweenRuns" -> {
                    val runs = payload.int("runs") ?: prev.battleIndex
                    val remaining = prevBudget.maxRuns?.let { (it - runs).coerceAtLeast(0) }
                    val summary = if (prevBudget.maxRuns != null) {
                        "Run $runs/${prevBudget.maxRuns}"
                    } else {
                        "Completed $runs run(s)"
                    }
                    supervisor.updateProgress(
                        runEpoch = runEpoch,
                        phase = "battle",
                        stepSummary = summary,
                        checkpoint = prev.copy(battleIndex = runs, stageLabel = "between_runs", detail = summary),
                        budget = prevBudget.copy(remainingRuns = remaining ?: prevBudget.remainingRuns),
                    )
                }
                "ConditionalBattleCompleted", "ConditionalBattlePaused" -> {
                    val wave = payload.int("wave") ?: prev.wave
                    val turn = payload.int("turn") ?: prev.turn
                    val reason = payload.str("reason")
                    val stage = "W${wave}T${turn}"
                    val summary = if (reason != null) "$stage · $reason" else "$stage · $code"
                    supervisor.updateProgress(
                        runEpoch = runEpoch,
                        phase = if (code == "ConditionalBattlePaused") "attention" else "battle",
                        stepSummary = summary,
                        checkpoint = prev.copy(wave = wave, turn = turn, stageLabel = stage, detail = summary),
                    )
                }
                "NavigationWaiting", "NavigationClick", "NavigationSwipe", "NavigationLocated", "NavigationStopped" -> {
                    val detail = payload.str("reason") ?: payload.str("evidence") ?: code
                    supervisor.updateProgress(
                        runEpoch = runEpoch,
                        phase = "navigation",
                        stepSummary = detail,
                        checkpoint = prev.copy(stageLabel = code, detail = detail),
                    )
                }
                "ExtendedSupportClick", "ExtendedSupportToggleSkills", "ExtendedSupportSwitchTab",
                "ExtendedSupportScroll", "ExtendedSupportRefresh", "ExtendedSupportRecheck", "ExtendedSupportStopped",
                -> {
                    val extra = payload.str("reason") ?: payload.str("targetTab") ?: payload.str("memberType")
                    val summary = if (extra != null) "$code · $extra" else code
                    supervisor.updateProgress(
                        runEpoch = runEpoch,
                        phase = "support",
                        stepSummary = summary,
                        checkpoint = prev.copy(stageLabel = code, detail = summary),
                    )
                }
                "ClickingNPs", "ClickingCards", "CEGet", "CEDropped", "BondLevelUp",
                "WaitForAPRegen", "SupportListUpdatingIn", "FailedToDetermineCards",
                -> {
                    val minutes = payload.int("minutes")
                    val summary = if (code == "WaitForAPRegen" && minutes != null) {
                        "WaitForAPRegen (${minutes}m)"
                    } else {
                        code
                    }
                    supervisor.updateProgress(
                        runEpoch = runEpoch,
                        phase = "battle",
                        stepSummary = summary,
                        checkpoint = prev.copy(stageLabel = code, detail = summary),
                    )
                }
                else -> {
                    val stepMsg = payload.str("step") ?: payload.str("stage") ?: payload.str("message")
                    val battleIndex = payload.int("battleIndex")
                    val wave = payload.int("wave")
                    val turn = payload.int("turn")
                    if (stepMsg != null || battleIndex != null || wave != null || turn != null) {
                        val nextCheckpoint = TaskCheckpoint(
                            battleIndex = battleIndex ?: prev.battleIndex,
                            wave = wave ?: prev.wave,
                            turn = turn ?: prev.turn,
                            stageLabel = payload.str("stage") ?: prev.stageLabel,
                            detail = stepMsg ?: prev.detail,
                        )
                        supervisor.updateProgress(
                            runEpoch = runEpoch,
                            phase = eventName.ifBlank { snap.phase },
                            stepSummary = stepMsg ?: prev.detail,
                            checkpoint = nextCheckpoint,
                        )
                    }
                }
            }
        }

        return AppliedTaskEvent(eventName = eventName)
    }
}

/**
 * Process-wide singleton binding [NativeTaskSupervisor] to Android foreground services,
 * [NativeFgaBridge], and capture/session fault paths without any `MainActivity` or WebView reference.
 */
object NativeTaskSupervisorRuntime {
    private val authEpochCounter = java.util.concurrent.atomic.AtomicLong(0L)

    val supervisor = NativeTaskSupervisor(clockMs = { System.currentTimeMillis() })

    @Volatile
    var nativeStopHandler: ((instanceId: String) -> Unit)? = null

    @Volatile
    var inputFenceHandler: (() -> Unit)? = null

    val onCancelListeners = CopyOnWriteArrayList<(reason: String) -> Unit>()
    val onFaultListeners = CopyOnWriteArrayList<(cause: String) -> Unit>()

    fun nextAuthorizedSessionEpoch(): Long = authEpochCounter.incrementAndGet()

    fun requestCancel(reason: String = "user_requested"): SupervisedTaskSnapshot {
        val sanitizedReason = reason.ifBlank { "user_requested" }
        onCancelListeners.forEach { listener -> runCatching { listener(sanitizedReason) } }
        val snapshot = supervisor.requestCancel(
            reason = sanitizedReason,
            onNativeCancel = { instanceId, _ ->
                val handler = nativeStopHandler
                if (handler != null) {
                    handler(instanceId)
                } else {
                    runCatching { NativeFgaBridge.stopActiveTaskDirect() }
                }
            },
        )
        // Defense-in-depth: if NativeFgaBridge has an active instance not yet cleared, also signal it directly.
        if (!snapshot.isBusy && NativeFgaBridge.isRunning()) {
            runCatching { NativeFgaBridge.stopActiveTaskDirect() }
        }
        return snapshot
    }

    fun onCaptureOrPermissionLost(cause: String, recoveryNote: String): SupervisedTaskSnapshot {
        val sanitizedCause = cause.ifBlank { "capture_or_permission_lost" }
        onFaultListeners.forEach { listener -> runCatching { listener(sanitizedCause) } }
        return supervisor.onCaptureOrPermissionLost(
            cause = sanitizedCause,
            recoveryNote = recoveryNote,
            invalidateAuthEpoch = true,
            onFenceInput = {
                inputFenceHandler?.invoke()
                runCatching { LocalInputService.instance?.cancelAndDiscardPending(sanitizedCause) }
            },
            onNativeCancel = { instanceId, _ ->
                val handler = nativeStopHandler
                if (handler != null) {
                    handler(instanceId)
                } else {
                    runCatching { NativeFgaBridge.stopActiveTaskDirect() }
                }
            },
        )
    }
}
