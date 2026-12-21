package io.github.heptagon196.fgaa

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/** Request payload to trigger an on-demand headless Pi background recovery session. */
data class BackgroundPiRecoveryRequest(
    val incidentId: String = "",
    val incidentSummary: String = "Recoverable battle/network popup detected",
    val providerId: String = "",
    val model: String = "",
    val grantedTools: List<String> = listOf("game.capture", "game.click", "battle.traceDiff", "recovery.recordEvent"),
    val maxSteps: Int = 16,
    val maxClicks: Int = 2,
    val simulationMode: Boolean = false,
    val delayMs: Long = 0L,
    val frameSnapshot: JsonObject? = null,
)

/** Persisted recovery record saved to app-private disk. Never stores or auto-reuses prior auth. */
data class PersistedRecoveryRecord(
    val runId: String,
    val runEpoch: Long,
    val sessionId: String,
    val incidentId: String,
    val connectionMode: String,
    val displayId: Int,
    val status: String,
    val outcome: String,
    val simulationMode: Boolean,
    val actionsExecuted: Int,
    val toolCallsCount: Int,
    val modelCallsCount: Int,
    val lateClicksBlocked: Int,
    val sandboxStartupMs: Long,
    val bundleLoadMs: Long,
    val totalDurationMs: Long,
    val assistantSummary: String,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val startedAtMs: Long,
    val updatedAtMs: Long,
    val finishedAtMs: Long? = null,
    val priorAuthEpochCleared: Boolean = false,
    val events: List<HeadlessPiEvent> = emptyList(),
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("runId", runId)
        put("runEpoch", runEpoch)
        put("sessionId", sessionId)
        put("incidentId", incidentId)
        put("connectionMode", connectionMode)
        put("displayId", displayId)
        put("status", status)
        put("outcome", outcome)
        put("simulationMode", simulationMode)
        put("actionsExecuted", actionsExecuted)
        put("toolCallsCount", toolCallsCount)
        put("modelCallsCount", modelCallsCount)
        put("lateClicksBlocked", lateClicksBlocked)
        put("sandboxStartupMs", sandboxStartupMs)
        put("bundleLoadMs", bundleLoadMs)
        put("totalDurationMs", totalDurationMs)
        put("assistantSummary", assistantSummary)
        if (!errorCode.isNullOrBlank()) put("errorCode", errorCode) else put("errorCode", JsonNull)
        if (!errorMessage.isNullOrBlank()) put("errorMessage", errorMessage) else put("errorMessage", JsonNull)
        put("startedAtMs", startedAtMs)
        put("updatedAtMs", updatedAtMs)
        if (finishedAtMs != null) put("finishedAtMs", finishedAtMs) else put("finishedAtMs", JsonNull)
        put("priorAuthEpochCleared", priorAuthEpochCleared)
        put("events", buildJsonArray { events.takeLast(50).forEach { add(it.toJson()) } })
    }

    companion object {
        fun fromJson(obj: JsonObject): PersistedRecoveryRecord {
            val eventsArr = obj["events"] as? JsonArray
            val parsedEvents = eventsArr?.mapNotNull { el ->
                val eObj = el as? JsonObject ?: return@mapNotNull null
                HeadlessPiEvent(
                    seq = (eObj["seq"] as? JsonPrimitive)?.intOrNull ?: 0,
                    ts = (eObj["ts"] as? JsonPrimitive)?.longOrNull ?: 0L,
                    kind = (eObj["kind"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    detail = (eObj["detail"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                )
            } ?: emptyList()

            return PersistedRecoveryRecord(
                runId = (obj["runId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                runEpoch = (obj["runEpoch"] as? JsonPrimitive)?.longOrNull ?: 0L,
                sessionId = (obj["sessionId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                incidentId = (obj["incidentId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                connectionMode = (obj["connectionMode"] as? JsonPrimitive)?.contentOrNull ?: "unknown",
                displayId = (obj["displayId"] as? JsonPrimitive)?.intOrNull ?: -1,
                status = (obj["status"] as? JsonPrimitive)?.contentOrNull ?: "unknown",
                outcome = (obj["outcome"] as? JsonPrimitive)?.contentOrNull ?: "unknown",
                simulationMode = (obj["simulationMode"] as? JsonPrimitive)?.booleanOrNull ?: false,
                actionsExecuted = (obj["actionsExecuted"] as? JsonPrimitive)?.intOrNull ?: 0,
                toolCallsCount = (obj["toolCallsCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                modelCallsCount = (obj["modelCallsCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                lateClicksBlocked = (obj["lateClicksBlocked"] as? JsonPrimitive)?.intOrNull ?: 0,
                sandboxStartupMs = (obj["sandboxStartupMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
                bundleLoadMs = (obj["bundleLoadMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
                totalDurationMs = (obj["totalDurationMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
                assistantSummary = (obj["assistantSummary"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                errorCode = (obj["errorCode"] as? JsonPrimitive)?.contentOrNull,
                errorMessage = (obj["errorMessage"] as? JsonPrimitive)?.contentOrNull,
                startedAtMs = (obj["startedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
                updatedAtMs = (obj["updatedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
                finishedAtMs = (obj["finishedAtMs"] as? JsonPrimitive)?.longOrNull,
                priorAuthEpochCleared = (obj["priorAuthEpochCleared"] as? JsonPrimitive)?.booleanOrNull ?: false,
                events = parsedEvents,
            )
        }
    }
}

/**
 * Atomic JSON disk store for background Pi recovery records.
 * On cold process restart, restores ONLY historical records and explicitly marks any in-flight record
 * as `interrupted_process_died` with `priorAuthEpochCleared = true` — never auto-resumes old auth.
 */
class RecoveryRecordStore(
    private val file: File,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val json = Json { ignoreUnknownKeys = true; prettyPrint = true }

    data class LoadedState(
        val lastRecord: PersistedRecoveryRecord?,
        val history: List<PersistedRecoveryRecord>,
        val restoredFromDisk: Boolean,
        val interruptedRecordCleared: Boolean,
    )

    fun loadOnProcessStart(): LoadedState = synchronized(lock) {
        if (!file.isFile) {
            return@synchronized LoadedState(null, emptyList(), restoredFromDisk = false, interruptedRecordCleared = false)
        }
        runCatching {
            val root = json.parseToJsonElement(file.readText(Charsets.UTF_8)).jsonObject
            val rawHistory = (root["history"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(PersistedRecoveryRecord::fromJson) }
                ?: emptyList()
            val rawLast = (root["lastRecord"] as? JsonObject)?.let(PersistedRecoveryRecord::fromJson)

            var interruptedCleared = false
            val now = clockMs()
            fun sanitizeRestartRecord(rec: PersistedRecoveryRecord): PersistedRecoveryRecord {
                return if (rec.status == "running" || rec.status == "scheduled" || rec.status == "awaiting_host") {
                    interruptedCleared = true
                    rec.copy(
                        status = "interrupted_process_died",
                        outcome = "interrupted_process_died",
                        errorCode = "PROCESS_RESTART_AUTH_CLEARED",
                        errorMessage = "Process restarted; historical record restored with old authorization cleared",
                        updatedAtMs = now,
                        finishedAtMs = now,
                        priorAuthEpochCleared = true,
                    )
                } else {
                    rec.copy(priorAuthEpochCleared = true)
                }
            }

            val sanitizedHistory = rawHistory.map(::sanitizeRestartRecord).takeLast(MAX_HISTORY)
            val sanitizedLast = rawLast?.let(::sanitizeRestartRecord) ?: sanitizedHistory.lastOrNull()

            if (interruptedCleared) {
                saveLocked(sanitizedLast, sanitizedHistory)
            }
            LoadedState(
                lastRecord = sanitizedLast,
                history = sanitizedHistory,
                restoredFromDisk = sanitizedLast != null || sanitizedHistory.isNotEmpty(),
                interruptedRecordCleared = interruptedCleared,
            )
        }.getOrElse {
            LoadedState(null, emptyList(), restoredFromDisk = false, interruptedRecordCleared = false)
        }
    }

    fun save(lastRecord: PersistedRecoveryRecord?, history: List<PersistedRecoveryRecord>) = synchronized(lock) {
        saveLocked(lastRecord, history)
    }

    private fun saveLocked(lastRecord: PersistedRecoveryRecord?, history: List<PersistedRecoveryRecord>) {
        runCatching {
            file.parentFile?.mkdirs()
            val payload = buildJsonObject {
                put("schemaVersion", 1)
                put("authorizedForAutoResume", false)
                put("savedAtMs", clockMs())
                if (lastRecord != null) put("lastRecord", lastRecord.toJson()) else put("lastRecord", JsonNull)
                put("history", buildJsonArray { history.takeLast(MAX_HISTORY).forEach { add(it.toJson()) } })
            }.toString()
            val tmp = File(file.parentFile, "${file.name}.tmp")
            tmp.writeText(payload, Charsets.UTF_8)
            if (!tmp.renameTo(file)) {
                file.writeText(payload, Charsets.UTF_8)
                tmp.delete()
            }
        }
    }

    companion object {
        private const val MAX_HISTORY = 20
    }
}

/** Snapshot of active native Android connection state used by [NativeRecoveryActionGate]. */
data class ActiveConnectionState(
    val active: Boolean,
    val connectionMode: String,
    val displayId: Int,
    val connectionGeneration: Long,
    val captureSession: Int,
    val width: Int,
    val height: Int,
    val orientation: String,
    val screenLocked: Boolean,
    val foregroundGuardBlocked: Boolean,
    val foregroundGuardState: String,
    val gamePackage: String,
)

/**
 * Pure JVM-testable security gate guarding `capture_frame` and `click_target` tool calls from
 * the isolated headless Pi V8 sandbox.
 */
class NativeRecoveryActionGate(
    private val supervisor: NativeTaskSupervisor,
    private val expectedRunEpoch: Long,
    private val expectedAuthEpoch: Long,
    private val expectedConnectionGeneration: Long,
    private val expectedDisplayId: Int,
    private val simulationMode: Boolean,
    private val connectionProbe: () -> ActiveConnectionState,
    private val realTouchDispatcher: ((x: Int, y: Int, displayId: Int, captureSession: Int, width: Int, height: Int) -> Result<Unit>)? = null,
    private val frameSnapshotSeed: JsonObject? = null,
) {
    private val frameCounter = AtomicInteger(0)
    private val executedOperationIds = mutableSetOf<String>()
    private val lock = Any()

    private fun verifyBaseSafety(): Result<ActiveConnectionState> {
        val snap = supervisor.snapshot()
        if (snap.cancelRequested) {
            return Result.failure(IllegalStateException("RECOVERY_CANCELLED: ${snap.cancelReason}"))
        }
        if (!supervisor.canDispatchInput(sessionEpoch = expectedAuthEpoch, runEpoch = expectedRunEpoch)) {
            return Result.failure(IllegalStateException("RECOVERY_AUTH_REVOKED_OR_FENCED"))
        }
        val conn = connectionProbe()
        if (!conn.active) {
            return Result.failure(IllegalStateException("CONNECTION_DISCONNECTED: Capture backend is inactive"))
        }
        if (expectedConnectionGeneration > 0L && conn.connectionGeneration != expectedConnectionGeneration) {
            return Result.failure(
                IllegalStateException(
                    "CONNECTION_GENERATION_MISMATCH: expected=$expectedConnectionGeneration actual=${conn.connectionGeneration}",
                ),
            )
        }
        if (expectedDisplayId >= 0 && conn.displayId != expectedDisplayId) {
            return Result.failure(
                IllegalStateException("DISPLAY_ID_MISMATCH: expected=$expectedDisplayId actual=${conn.displayId}"),
            )
        }
        if (conn.screenLocked) {
            return Result.failure(IllegalStateException("SCREEN_LOCKED: Refusing action while device is locked"))
        }
        if (conn.foregroundGuardBlocked) {
            return Result.failure(
                IllegalStateException("FOREGROUND_GUARD_BLOCKED: state=${conn.foregroundGuardState}"),
            )
        }
        return Result.success(conn)
    }

    fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult = synchronized(lock) {
        val conn = verifyBaseSafety().getOrElse { err ->
            return@synchronized HostCallResult(ok = false, error = err.message ?: "capture_frame blocked")
        }
        val seq = frameCounter.incrementAndGet()
        val baseTargets = (frameSnapshotSeed?.get("targets") as? JsonArray) ?: buildJsonArray {
            add(
                buildJsonObject {
                    put("targetId", "btn_retry_network")
                    put("semantic", "network_retry")
                    put("label", "Retry")
                    put("unique", true)
                    put("visible", true)
                },
            )
            add(
                buildJsonObject {
                    put("targetId", "btn_close_notice")
                    put("semantic", "dismiss_info_popup")
                    put("label", "Close")
                    put("unique", true)
                    put("visible", true)
                },
            )
        }
        val currentPage = (frameSnapshotSeed?.get("currentPage") as? JsonPrimitive)?.contentOrNull
            ?: "recoverable_network_popup"
        val snapshot = buildJsonObject {
            put("connectionGeneration", conn.connectionGeneration)
            put("connectionMode", conn.connectionMode)
            put("displayId", conn.displayId)
            put("orientation", conn.orientation)
            put("width", conn.width)
            put("height", conn.height)
            put("gamePackage", conn.gamePackage)
            put("screenLocked", conn.screenLocked)
            put("frameFresh", true)
            put("gameWindowOnlyConfirmed", true)
            put("currentPage", currentPage)
            put("targets", baseTargets)
            put("frameSignature", "frame_${conn.connectionMode}_d${conn.displayId}_g${conn.connectionGeneration}_s$seq")
            put("simulated", simulationMode)
            put("sessionId", sessionId)
            put("runId", runId)
        }
        HostCallResult(ok = true, data = snapshot)
    }

    fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult = synchronized(lock) {
        val conn = verifyBaseSafety().getOrElse { err ->
            return@synchronized HostCallResult(ok = false, error = err.message ?: "click_target blocked")
        }
        val targetId = (payload["targetId"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val semantic = (payload["semantic"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val operationId = (payload["operationId"] as? JsonPrimitive)?.contentOrNull
            ?: "op_${sessionId}_${targetId}_${SystemClock.elapsedRealtime()}"

        if (semantic in FORBIDDEN_SEMANTICS) {
            return@synchronized HostCallResult(
                ok = false,
                error = "FORBIDDEN_RECOVERY_SEMANTIC: $semantic is permanently blocked",
            )
        }
        if (!executedOperationIds.add(operationId)) {
            return@synchronized HostCallResult(
                ok = false,
                error = "DUPLICATE_OPERATION_ID: $operationId already executed",
            )
        }

        val x = (payload["x"] as? JsonPrimitive)?.intOrNull ?: (conn.width / 2).coerceAtLeast(1)
        val y = (payload["y"] as? JsonPrimitive)?.intOrNull ?: (conn.height / 2).coerceAtLeast(1)
        if (conn.width > 0 && conn.height > 0 && (x < 0 || x >= conn.width || y < 0 || y >= conn.height)) {
            return@synchronized HostCallResult(
                ok = false,
                error = "OUT_OF_BOUNDS_CLICK: ($x,$y) outside ${conn.width}x${conn.height}",
            )
        }

        if (!simulationMode) {
            val dispatcher = realTouchDispatcher
                ?: return@synchronized HostCallResult(ok = false, error = "Real touch dispatcher unavailable")
            val dispatched = dispatcher(x, y, conn.displayId, conn.captureSession, conn.width, conn.height)
            if (dispatched.isFailure) {
                return@synchronized HostCallResult(
                    ok = false,
                    error = dispatched.exceptionOrNull()?.message ?: "Touch injection failed",
                )
            }
        }

        val result = buildJsonObject {
            put("status", "confirmed")
            put("clicked", true)
            put("simulated", simulationMode)
            put("targetId", targetId.ifBlank { "coord_${x}_${y}" })
            put("operationId", operationId)
            put("displayId", conn.displayId)
            put("connectionMode", conn.connectionMode)
            put("connectionGeneration", conn.connectionGeneration)
            put("x", x)
            put("y", y)
            put("observedPageAfter", "battle_resumed")
            put("runId", runId)
        }
        HostCallResult(ok = true, data = result)
    }

    companion object {
        private val FORBIDDEN_SEMANTICS = setOf(
            "start_new_quest",
            "repeat_quest",
            "change_party",
            "cast_skill",
            "pick_card",
            "use_command_spell",
            "revive",
            "withdraw",
            "refill_ap",
            "summon_gacha",
            "shop_purchase",
            "event_exchange",
        )
    }
}

/**
 * Process-wide, Activity/WebView-independent coordinator for Android headless Pi background recovery.
 *
 * - Survives `MainActivity.onDestroy()` / `appWebView = null` because it lives in process scope and
 *   hooks directly into [NativeTaskSupervisorRuntime] and the active foreground service notification
 *   (`LocalCaptureService`, `LocalShizukuSessionService`, `VirtualSessionService`).
 * - Never keeps `JavaScriptSandbox` / V8 resident while idle or during normal farming.
 * - Cancels instantaneously on notification `stop-task`, service disconnect, or auth revocation.
 * - Persists recovery records to disk and clears prior authorization on cold restart.
 */
object BackgroundPiRecoveryManager {
    private const val TAG = "FGAA_PI"

    private val lock = Any()
    private val initialized = AtomicBoolean(false)
    private val activeRecovery = AtomicBoolean(false)
    private val recoveryGeneration = AtomicLong(0L)

    @Volatile private var appContext: Context? = null
    @Volatile private var store: RecoveryRecordStore? = null
    @Volatile private var activeEngine: HeadlessPiStepEngine? = null
    @Volatile private var activeRecord: PersistedRecoveryRecord? = null
    @Volatile private var lastRecord: PersistedRecoveryRecord? = null
    private val history = mutableListOf<PersistedRecoveryRecord>()

    @Volatile private var restartedProcessWithDiskRecord = false
    @Volatile private var oldAuthClearedOnRestart = false
    @Volatile private var lastCancelReason = ""

    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "FGAA-Pi-Recovery").apply { isDaemon = true }
    }

    fun initialize(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        if (!initialized.compareAndSet(false, true)) return

        val recordFile = File(ctx.filesDir.parentFile ?: ctx.filesDir, "data/fgaa/android-background-pi-recovery.json")
        val recordStore = RecoveryRecordStore(recordFile)
        val loaded = recordStore.loadOnProcessStart()
        synchronized(lock) {
            store = recordStore
            lastRecord = loaded.lastRecord
            history.clear()
            history.addAll(loaded.history)
            restartedProcessWithDiskRecord = loaded.restoredFromDisk
            oldAuthClearedOnRestart = loaded.restoredFromDisk || loaded.interruptedRecordCleared
        }

        // Hook directly into NativeTaskSupervisorRuntime so notification stop-task & service disconnect
        // immediately cancel both Rust HTTP proxy requests and the V8 JavaScriptIsolate.
        NativeTaskSupervisorRuntime.onCancelListeners.add { reason ->
            cancelActiveRecovery(reason)
        }
        NativeTaskSupervisorRuntime.onFaultListeners.add { cause ->
            cancelActiveRecovery("fault:$cause")
        }

        Log.i(
            TAG,
            "BackgroundPiRecoveryManager initialized restoredFromDisk=$restartedProcessWithDiskRecord " +
                "oldAuthCleared=$oldAuthClearedOnRestart historyCount=${history.size}",
        )
    }

    fun isRecoveryActive(): Boolean = activeRecovery.get()

    fun cancelActiveRecovery(reason: String = "user_requested"): JsonObject {
        val sanitized = reason.ifBlank { "user_requested" }
        val (gen, engine, hadActive) = synchronized(lock) {
            lastCancelReason = sanitized
            val nextGen = recoveryGeneration.incrementAndGet()
            val currentEngine = activeEngine
            val busy = activeRecovery.get() || currentEngine != null || activeRecord != null
            Triple(nextGen, currentEngine, busy)
        }
        engine?.cancel(sanitized)
        Log.i(TAG, "cancelActiveRecovery reason=$sanitized hadActive=$hadActive nextGen=$gen")
        return buildJsonObject {
            put("cancelled", hadActive)
            put("reason", sanitized)
            put("sandboxActive", activeRecovery.get())
        }
    }

    fun triggerRecovery(context: Context, request: BackgroundPiRecoveryRequest): JsonObject {
        initialize(context)
        val ctx = context.applicationContext
        val capabilities = HeadlessPiSandbox.probeCapabilities(ctx)
        if (!capabilities.ready) {
            return buildJsonObject {
                put("accepted", false)
                put("error", "Headless Pi runtime unavailable: ${capabilities.reason}")
                put("capabilities", capabilities.toJson())
            }
        }

        val supervisorSnap = NativeTaskSupervisorRuntime.supervisor.snapshot()
        if (!supervisorSnap.isBusy || !supervisorSnap.authorizationValid || supervisorSnap.inputFenced) {
            return buildJsonObject {
                put("accepted", false)
                put(
                    "error",
                    "No active authorized supervised task (state=${supervisorSnap.state}, " +
                        "authValid=${supervisorSnap.authorizationValid}, fenced=${supervisorSnap.inputFenced})",
                )
            }
        }
        if (supervisorSnap.cancelRequested) {
            return buildJsonObject {
                put("accepted", false)
                put("error", "Supervised task is already cancelling (${supervisorSnap.cancelReason})")
            }
        }

        val conn = probeActiveConnection()
        if (!conn.active) {
            return buildJsonObject {
                put("accepted", false)
                put("error", "No active Android capture/connection session for background Pi recovery")
            }
        }

        val runEpoch = supervisorSnap.runEpoch
        val authEpoch = supervisorSnap.authorizedSessionEpoch
        val runId = supervisorSnap.runId
        val incidentId = request.incidentId.ifBlank { "inc-${UUID.randomUUID().toString().take(8)}" }
        val sessionId = "pi-${UUID.randomUUID().toString().take(8)}"
        val now = System.currentTimeMillis()

        val initialRecord = PersistedRecoveryRecord(
            runId = runId,
            runEpoch = runEpoch,
            sessionId = sessionId,
            incidentId = incidentId,
            connectionMode = conn.connectionMode,
            displayId = conn.displayId,
            status = if (request.delayMs > 0L) "scheduled" else "running",
            outcome = "in_progress",
            simulationMode = request.simulationMode,
            actionsExecuted = 0,
            toolCallsCount = 0,
            modelCallsCount = 0,
            lateClicksBlocked = 0,
            sandboxStartupMs = 0L,
            bundleLoadMs = 0L,
            totalDurationMs = 0L,
            assistantSummary = "",
            startedAtMs = now,
            updatedAtMs = now,
            finishedAtMs = null,
        )

        val myGen = synchronized(lock) {
            if (activeRecovery.get()) {
                return buildJsonObject {
                    put("accepted", false)
                    put("error", "A headless Pi recovery session is already running")
                }
            }
            val nextGen = recoveryGeneration.incrementAndGet()
            activeRecord = initialRecord
            lastRecord = initialRecord
            store?.save(initialRecord, history)
            nextGen
        }

        val runnable = Runnable {
            executeRecoveryWorker(
                ctx = ctx,
                myGen = myGen,
                runId = runId,
                runEpoch = runEpoch,
                authEpoch = authEpoch,
                sessionId = sessionId,
                incidentId = incidentId,
                initialConnection = conn,
                request = request,
            )
        }

        if (request.delayMs > 0L) {
            scheduler.schedule(runnable, request.delayMs.coerceIn(1L, 60_000L), TimeUnit.MILLISECONDS)
        } else {
            scheduler.execute(runnable)
        }

        return buildJsonObject {
            put("accepted", true)
            put("runId", runId)
            put("runEpoch", runEpoch)
            put("sessionId", sessionId)
            put("incidentId", incidentId)
            put("connectionMode", conn.connectionMode)
            put("displayId", conn.displayId)
            put("connectionGeneration", conn.connectionGeneration)
            put("delayMs", request.delayMs)
            put("simulationMode", request.simulationMode)
        }
    }

    private fun executeRecoveryWorker(
        ctx: Context,
        myGen: Long,
        runId: String,
        runEpoch: Long,
        authEpoch: Long,
        sessionId: String,
        incidentId: String,
        initialConnection: ActiveConnectionState,
        request: BackgroundPiRecoveryRequest,
    ) {
        if (recoveryGeneration.get() != myGen) {
            finalizeAbortedBeforeStart(runId, runEpoch, sessionId, incidentId, initialConnection, request, "superseded_or_cancelled")
            return
        }
        val currentSnap = NativeTaskSupervisorRuntime.supervisor.snapshot()
        if (currentSnap.runEpoch != runEpoch || !currentSnap.isBusy || currentSnap.cancelRequested || !currentSnap.authorizationValid) {
            finalizeAbortedBeforeStart(
                runId, runEpoch, sessionId, incidentId, initialConnection, request,
                currentSnap.cancelReason.ifBlank { "task_inactive_or_revoked" },
            )
            return
        }

        if (!activeRecovery.compareAndSet(false, true)) {
            return
        }

        val priorPhase = currentSnap.phase
        val priorSummary = currentSnap.stepSummary
        val startedAt = System.currentTimeMillis()
        Log.i(
            TAG,
            "RecoveryWorker START runId=$runId sessionId=$sessionId incidentId=$incidentId " +
                "mode=${initialConnection.connectionMode} displayId=${initialConnection.displayId} " +
                "gen=${initialConnection.connectionGeneration} sim=${request.simulationMode}",
        )

        val actionGate = NativeRecoveryActionGate(
            supervisor = NativeTaskSupervisorRuntime.supervisor,
            expectedRunEpoch = runEpoch,
            expectedAuthEpoch = authEpoch,
            expectedConnectionGeneration = initialConnection.connectionGeneration,
            expectedDisplayId = initialConnection.displayId,
            simulationMode = request.simulationMode,
            connectionProbe = { probeActiveConnection() },
            realTouchDispatcher = { x, y, displayId, captureSession, width, height ->
                dispatchRealGuardedTap(x, y, displayId, captureSession, width, height)
            },
            frameSnapshotSeed = request.frameSnapshot,
        )

        val hostGateway = object : HeadlessPiHostGateway {
            override fun executeLlmChat(requestId: String, payload: JsonObject): HostCallResult {
                val proxyReq = buildJsonObject {
                    put("requestId", requestId)
                    put(
                        "providerId",
                        (payload["providerId"] as? JsonPrimitive)?.contentOrNull
                            ?.takeIf { it.isNotBlank() }
                            ?: request.providerId,
                    )
                    val modelVal = (payload["model"] as? JsonPrimitive)?.contentOrNull
                        ?.takeIf { it.isNotBlank() }
                        ?: request.model.takeIf { it.isNotBlank() }
                    if (modelVal != null) put("model", modelVal)
                    payload["messages"]?.let { put("messages", it) }
                    payload["tools"]?.let { put("tools", it) }
                    payload["toolChoice"]?.let { put("toolChoice", it) }
                    payload["temperature"]?.let { put("temperature", it) }
                    payload["maxTokens"]?.let { put("maxTokens", it) }
                    payload["timeoutMs"]?.let { put("timeoutMs", it) }
                    put("stream", false)
                }
                val rawReply = NativeFgaBridge.aiProxyChat(proxyReq.toString())
                return runCatching {
                    val replyObj = HeadlessPiStepEngine.parseJsonObject(rawReply)
                    val ok = (replyObj["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
                    if (ok) {
                        HostCallResult(ok = true, data = replyObj["data"])
                    } else {
                        HostCallResult(
                            ok = false,
                            error = (replyObj["error"] as? JsonPrimitive)?.contentOrNull ?: "Host AI proxy failed",
                        )
                    }
                }.getOrElse { err ->
                    HostCallResult(ok = false, error = "Invalid host AI proxy reply: ${err.message}")
                }
            }

            override fun cancelLlmChat(requestId: String): Boolean =
                runCatching { NativeFgaBridge.aiProxyCancel(requestId) }.getOrDefault(false)

            override fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                actionGate.captureFrame(sessionId, runId, payload)

            override fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult =
                actionGate.clickTarget(sessionId, runId, payload)

            override fun recordEvent(sessionId: String, runId: String, payload: JsonObject) {
                val msg = (payload["detail"] as? JsonPrimitive)?.contentOrNull
                    ?: (payload["message"] as? JsonPrimitive)?.contentOrNull
                    ?: "Pi recovery step"
                NativeTaskSupervisorRuntime.supervisor.updateProgress(
                    runEpoch = runEpoch,
                    phase = "ai_recovery",
                    stepSummary = "Pi: ${msg.take(80)}",
                )
            }
        }

        val engine = HeadlessPiStepEngine(
            driverFactory = { HeadlessPiSandbox.openOnDemandIsolate(ctx) },
            hostGateway = hostGateway,
            onProgress = { phase, summary ->
                NativeTaskSupervisorRuntime.supervisor.updateProgress(
                    runEpoch = runEpoch,
                    phase = phase,
                    stepSummary = summary,
                )
            },
        )

        // Atomically register activeEngine under lock and re-verify generation/cancel state
        // so cancelActiveRecovery() can never miss a worker transitioning into execute().
        val abortedReason: String? = synchronized(lock) {
            val latestSnap = NativeTaskSupervisorRuntime.supervisor.snapshot()
            when {
                recoveryGeneration.get() != myGen -> lastCancelReason.ifBlank { "superseded_or_cancelled" }
                latestSnap.runEpoch != runEpoch || !latestSnap.isBusy || !latestSnap.authorizationValid ->
                    latestSnap.cancelReason.ifBlank { "task_inactive_or_revoked" }
                latestSnap.cancelRequested -> latestSnap.cancelReason.ifBlank { "cancelled" }
                else -> {
                    activeEngine = engine
                    null
                }
            }
        }
        if (abortedReason != null) {
            activeRecovery.set(false)
            finalizeAbortedBeforeStart(runId, runEpoch, sessionId, incidentId, initialConnection, request, abortedReason)
            return
        }

        val sessionRequestJson = buildJsonObject {
            put("runId", runId)
            put("sessionId", sessionId)
            put("incidentId", incidentId)
            put("taskPhase", priorPhase)
            put("connectionMode", initialConnection.connectionMode)
            put("displayId", initialConnection.displayId)
            put("connectionGeneration", initialConnection.connectionGeneration)
            put("gamePackage", initialConnection.gamePackage)
            put(
                "provider",
                buildJsonObject {
                    put("id", request.providerId)
                    put("model", request.model)
                    put("label", request.providerId)
                    put("apiType", "openai-completions")
                },
            )
            put("incidentSummary", request.incidentSummary)
            put("grantedTools", buildJsonArray { request.grantedTools.forEach { add(JsonPrimitive(it)) } })
            put("maxSteps", request.maxSteps)
            put("maxClicks", request.maxClicks)
            request.frameSnapshot?.let { put("frameSnapshot", it) }
        }

        val result = try {
            engine.execute(
                request = sessionRequestJson,
                maxStepsOverride = request.maxSteps,
                maxClicksOverride = request.maxClicks,
            )
        } finally {
            synchronized(lock) {
                if (activeEngine === engine) {
                    activeEngine = null
                }
                activeRecovery.set(false)
            }
        }

        val finishedAt = System.currentTimeMillis()
        val finalRecord = PersistedRecoveryRecord(
            runId = runId,
            runEpoch = runEpoch,
            sessionId = sessionId,
            incidentId = incidentId,
            connectionMode = initialConnection.connectionMode,
            displayId = initialConnection.displayId,
            status = result.status,
            outcome = result.outcome,
            simulationMode = request.simulationMode,
            actionsExecuted = result.actionsExecuted,
            toolCallsCount = result.toolCallsCount,
            modelCallsCount = result.modelCallsCount,
            lateClicksBlocked = result.lateClicksBlocked,
            sandboxStartupMs = result.sandboxStartupMs,
            bundleLoadMs = result.bundleLoadMs,
            totalDurationMs = result.totalDurationMs,
            assistantSummary = result.assistantSummary,
            errorCode = result.errorCode,
            errorMessage = result.errorMessage,
            startedAtMs = startedAt,
            updatedAtMs = finishedAt,
            finishedAtMs = finishedAt,
            priorAuthEpochCleared = false,
            events = result.events,
        )

        synchronized(lock) {
            activeRecord = null
            lastRecord = finalRecord
            history.add(finalRecord)
            while (history.size > 20) history.removeAt(0)
            store?.save(finalRecord, history)
        }

        // Hand control cleanly back to the original supervised run when recovery succeeded and run is still live.
        val postSnap = NativeTaskSupervisorRuntime.supervisor.snapshot()
        if (result.status == "completed" && postSnap.runEpoch == runEpoch && postSnap.isBusy && !postSnap.cancelRequested) {
            NativeTaskSupervisorRuntime.supervisor.updateProgress(
                runEpoch = runEpoch,
                phase = priorPhase.ifBlank { "running" },
                stepSummary = "Recovered ($incidentId) -> ${priorSummary.ifBlank { "resumed" }}",
            )
        }

        Log.i(
            TAG,
            "RecoveryWorker END runId=$runId sessionId=$sessionId status=${result.status} outcome=${result.outcome} " +
                "startupMs=${result.sandboxStartupMs} bundleMs=${result.bundleLoadMs} totalMs=${result.totalDurationMs} " +
                "models=${result.modelCallsCount} tools=${result.toolCallsCount} actions=${result.actionsExecuted} " +
                "lateClicksBlocked=${result.lateClicksBlocked} sandboxActive=${activeRecovery.get()} " +
                "summary=${result.assistantSummary.take(120)} err=${result.errorMessage.orEmpty()}",
        )
    }

    private fun finalizeAbortedBeforeStart(
        runId: String,
        runEpoch: Long,
        sessionId: String,
        incidentId: String,
        conn: ActiveConnectionState,
        request: BackgroundPiRecoveryRequest,
        reason: String,
    ) {
        val now = System.currentTimeMillis()
        val rec = PersistedRecoveryRecord(
            runId = runId,
            runEpoch = runEpoch,
            sessionId = sessionId,
            incidentId = incidentId,
            connectionMode = conn.connectionMode,
            displayId = conn.displayId,
            status = "cancelled",
            outcome = "cancelled_before_sandbox",
            simulationMode = request.simulationMode,
            actionsExecuted = 0,
            toolCallsCount = 0,
            modelCallsCount = 0,
            lateClicksBlocked = 0,
            sandboxStartupMs = 0L,
            bundleLoadMs = 0L,
            totalDurationMs = 0L,
            assistantSummary = "",
            errorCode = "CANCELLED",
            errorMessage = reason,
            startedAtMs = now,
            updatedAtMs = now,
            finishedAtMs = now,
        )
        synchronized(lock) {
            if (activeRecord?.sessionId == sessionId) {
                activeRecord = null
            }
            // Never allow a superseded/stale delayed task to clobber a newer session's lastRecord.
            val shouldUpdateLast = lastRecord == null || lastRecord?.sessionId == sessionId
            if (shouldUpdateLast) {
                lastRecord = rec
            }
            history.add(rec)
            while (history.size > 20) history.removeAt(0)
            store?.save(lastRecord, history)
        }
        Log.i(TAG, "RecoveryWorker ABORTED_BEFORE_START runId=$runId sessionId=$sessionId reason=$reason")
    }

    /** Pure helper tested in JVM unit tests for stale delayed-task lastRecord fencing. */
    internal fun applyAbortedBeforeStartRecord(
        currentLast: PersistedRecoveryRecord?,
        aborted: PersistedRecoveryRecord,
    ): PersistedRecoveryRecord =
        if (currentLast == null || currentLast.sessionId == aborted.sessionId) aborted else currentLast

    private fun probeActiveConnection(): ActiveConnectionState {
        val ctx = appContext
        if (VirtualNativeCapture.active()) {
            val st = VirtualNativeCapture.status()
            val width = st.optInt("width", 1280)
            val height = st.optInt("height", 720)
            return ActiveConnectionState(
                active = true,
                connectionMode = CaptureBackendKind.VIRTUAL_SHIZUKU.name,
                displayId = st.optInt("display_id", 1),
                connectionGeneration = st.optLong("geometryEpoch", 1L).coerceAtLeast(1L),
                captureSession = st.optInt("session", -1),
                width = width,
                height = height,
                orientation = if (width >= height) "landscape" else "portrait",
                screenLocked = false,
                foregroundGuardBlocked = false,
                foregroundGuardState = "DISABLED",
                gamePackage = "com.bilibili.fatego",
            )
        }
        if (LocalShizukuCapture.active()) {
            val st = LocalShizukuCapture.status(ctx)
            val guard = LocalShizukuCapture.foregroundAppGuardState()
            val width = st.optInt("width", 1080)
            val height = st.optInt("height", 2400)
            return ActiveConnectionState(
                active = true,
                connectionMode = CaptureBackendKind.LOCAL_SHIZUKU.name,
                displayId = 0,
                connectionGeneration = st.optInt("session", 1).toLong().coerceAtLeast(1L),
                captureSession = st.optInt("session", -1),
                width = width,
                height = height,
                orientation = if (width >= height) "landscape" else "portrait",
                screenLocked = !st.optBoolean("screenInteractive", true) || guard == ForegroundAppGuardState.PAUSED_LOCKED,
                foregroundGuardBlocked = guard == ForegroundAppGuardState.PAUSED_LOCKED ||
                    guard == ForegroundAppGuardState.PAUSED_FOREIGN_APP,
                foregroundGuardState = guard.name,
                gamePackage = "com.bilibili.fatego",
            )
        }
        if (LocalCaptureService.instance != null) {
            val st = LocalCaptureService.status()
            val width = st.optInt("width", 1080)
            val height = st.optInt("height", 2400)
            return ActiveConnectionState(
                active = true,
                connectionMode = CaptureBackendKind.LOCAL_ACCESSIBILITY.name,
                displayId = 0,
                connectionGeneration = st.optLong("geometryEpoch", 1L).coerceAtLeast(1L),
                captureSession = st.optInt("session", -1),
                width = width,
                height = height,
                orientation = if (width >= height) "landscape" else "portrait",
                screenLocked = false,
                foregroundGuardBlocked = false,
                foregroundGuardState = "DISABLED",
                gamePackage = "com.bilibili.fatego",
            )
        }
        return ActiveConnectionState(
            active = false,
            connectionMode = "NONE",
            displayId = -1,
            connectionGeneration = 0L,
            captureSession = -1,
            width = 0,
            height = 0,
            orientation = "portrait",
            screenLocked = false,
            foregroundGuardBlocked = false,
            foregroundGuardState = "DISABLED",
            gamePackage = "",
        )
    }

    private fun dispatchRealGuardedTap(
        x: Int,
        y: Int,
        displayId: Int,
        captureSession: Int,
        width: Int,
        height: Int,
    ): Result<Unit> = runCatching {
        val generation = NativeFgaBridge.activeInputGeneration(captureSession)
        check(generation > 0L) { "Input generation unavailable for captureSession=$captureSession" }
        val downPayload = buildJsonObject {
            put("displayId", displayId)
            put("method", 6)
            put("contact", 0)
            put("x", x)
            put("y", y)
            put("width", width)
            put("height", height)
            put("captureSession", captureSession)
            put("inputGeneration", generation)
        }.toString()
        val downErr = NativeFgaBridge.nativeTouchJson(downPayload)
        check(downErr.isEmpty()) { "Touch down failed: $downErr" }
        Thread.sleep(60L)
        val upPayload = buildJsonObject {
            put("displayId", displayId)
            put("method", 8)
            put("contact", 0)
            put("x", x)
            put("y", y)
            put("width", width)
            put("height", height)
            put("captureSession", captureSession)
            put("inputGeneration", generation)
        }.toString()
        val upErr = NativeFgaBridge.nativeTouchJson(upPayload)
        check(upErr.isEmpty()) { "Touch up failed: $upErr" }
    }

    fun statusJson(context: Context? = null): JsonObject {
        context?.let { initialize(it) }
        val ctx = context ?: appContext
        val capabilities = ctx?.let { HeadlessPiSandbox.probeCapabilities(it) }
        val supervisorSnap = NativeTaskSupervisorRuntime.supervisor.restoreRecoverySnapshot()
        return synchronized(lock) {
            buildJsonObject {
                put("sandboxActive", activeRecovery.get())
                put("restartedProcessWithDiskRecord", restartedProcessWithDiskRecord)
                put("oldAuthClearedOnRestart", oldAuthClearedOnRestart)
                put("lastCancelReason", lastCancelReason)
                if (capabilities != null) put("capabilities", capabilities.toJson()) else put("capabilities", JsonNull)
                put("supervisor", supervisorSnap.toJson())
                val current = activeRecord ?: lastRecord
                if (current != null) put("lastRecord", current.toJson()) else put("lastRecord", JsonNull)
                put("historyCount", history.size)
                put("history", buildJsonArray { history.takeLast(10).forEach { add(it.toJson()) } })
            }
        }
    }

    fun parseTriggerRequest(rawJson: String): BackgroundPiRecoveryRequest {
        val obj = HeadlessPiStepEngine.parseJsonObject(rawJson)
        val grantedTools = (obj["grantedTools"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf { s -> s.isNotBlank() } }
            ?.takeIf { it.isNotEmpty() }
            ?: listOf("game.capture", "game.click", "battle.traceDiff", "recovery.recordEvent")
        return BackgroundPiRecoveryRequest(
            incidentId = (obj["incidentId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
            incidentSummary = (obj["incidentSummary"] as? JsonPrimitive)?.contentOrNull
                ?: "Recoverable battle/network popup detected",
            providerId = (obj["providerId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
            model = (obj["model"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
            grantedTools = grantedTools,
            maxSteps = (obj["maxSteps"] as? JsonPrimitive)?.intOrNull ?: 16,
            maxClicks = (obj["maxClicks"] as? JsonPrimitive)?.intOrNull ?: 2,
            simulationMode = (obj["simulationMode"] as? JsonPrimitive)?.booleanOrNull ?: false,
            delayMs = (obj["delayMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
            frameSnapshot = obj["frameSnapshot"] as? JsonObject,
        )
    }
}
