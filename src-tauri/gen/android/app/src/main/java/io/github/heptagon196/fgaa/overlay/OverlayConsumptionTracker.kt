package io.github.heptagon196.fgaa.overlay

import io.github.heptagon196.fgaa.OverlayConsumptionDelta
import io.github.heptagon196.fgaa.OverlayOptionsStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/**
 * Tracks a single active current-page overlay run strictly bound by
 * `(launchId, instanceId, nativeTaskId, server, mode)` (Astra P1 #8) and translates
 * unified monotonic `resourceConsumption` events (plus legacy fallback / `finished`
 * reconciliation) into non-negative [OverlayConsumptionDelta]s persisted synchronously
 * via [OverlayOptionsStore.applyConsumption] (Astra P1 #9).
 *
 * Runs launched from saved presets or the WebView task queue lack the armed `launchId`
 * and therefore can NEVER hijack armed state or mutate current-page overlay options.
 */
internal class OverlayConsumptionTracker {
    private val lock = Any()

    private data class TrackedRun(
        val launchId: String,
        val server: String,
        val mode: String,
        val presetId: String? = null,
        val instanceId: String?,
        val nativeTaskId: Long?,
        var seenUnifiedEvent: Boolean = false,
        var lastRefills: Int = 0,
        var lastRuns: Int = 0,
        var lastMats: Int = 0,
        var lastCeDrops: Int = 0,
        var lastFpSummons: Int = 0,
    )

    private var armed: TrackedRun? = null
    private var active: TrackedRun? = null

    /**
     * Called immediately before `NativeFgaBridge.launchCurrentPage(..., launchId)` submits a task.
     * Requires a unique non-blank [launchId] so concurrent same-server/same-mode WebView tasks
     * cannot hijack the armed slot.
     */
    fun armLaunch(
        launchId: String,
        server: String,
        mode: String,
        instanceId: String? = null,
        presetId: String? = null,
    ) {
        val trimmedLaunchId = launchId.trim()
        require(trimmedLaunchId.isNotEmpty()) { "launchId must not be blank" }
        val normalizedMode = mode.trim()
        val normalizedPresetId = if (normalizedMode == "Battle") {
            presetId?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        synchronized(lock) {
            armed = TrackedRun(
                launchId = trimmedLaunchId,
                server = server.trim(),
                mode = normalizedMode,
                presetId = normalizedPresetId,
                instanceId = instanceId?.trim()?.takeIf { it.isNotEmpty() },
                nativeTaskId = null,
            )
        }
    }

    /**
     * Called when `launchCurrentPage` returns `{ taskId, launchId }`.
     * Binds [nativeTaskId] (and optional [instanceId]) strictly to the record matching [launchId].
     */
    fun bindLaunchedTask(launchId: String, nativeTaskId: Long, instanceId: String? = null) {
        val trimmedLaunchId = launchId.trim()
        if (trimmedLaunchId.isEmpty()) return
        val normalizedInstance = instanceId?.trim()?.takeIf { it.isNotEmpty() }
        synchronized(lock) {
            armed?.let { pending ->
                if (pending.launchId == trimmedLaunchId) {
                    armed = pending.copy(
                        nativeTaskId = nativeTaskId,
                        instanceId = normalizedInstance ?: pending.instanceId,
                    )
                }
            }
            active?.let { running ->
                if (running.launchId == trimmedLaunchId) {
                    active = running.copy(
                        nativeTaskId = running.nativeTaskId ?: nativeTaskId,
                        instanceId = running.instanceId ?: normalizedInstance,
                    )
                }
            }
        }
    }

    /** Clears an unstarted armed launch (matching [launchId] when specified, or unconditionally if null). */
    fun cancelArmed(launchId: String? = null) = synchronized(lock) {
        val target = launchId?.trim()?.takeIf { it.isNotEmpty() }
        if (target == null || armed?.launchId == target) {
            armed = null
        }
    }

    /**
     * Called when `NativeFgaBridge.run(...)` begins executing `(instanceId, nativeTaskId)` with [parameter].
     * Claims the armed launch ONLY when:
     * - `mode != "Detect"`
     * - `parameter.launchId` strictly equals `armed.launchId`
     * - `parameter.server == armed.server` and `parameter.mode == armed.mode`
     * - `instanceId` and `nativeTaskId` match if already bound
     */
    fun onNativeRunStarted(instanceId: String, nativeTaskId: Long, parameter: String): Boolean = synchronized(lock) {
        val pending = armed ?: return@synchronized false
        val root = runCatching { Json.parseToJsonElement(parameter) as? JsonObject }.getOrNull()
            ?: return@synchronized false
        val mode = root.strVal("mode").orEmpty()
        val server = root.strVal("server").orEmpty()
        val paramLaunchId = root.strVal("launchId").orEmpty()
        if (mode == "Detect" || mode != pending.mode || server != pending.server) {
            return@synchronized false
        }
        if (paramLaunchId != pending.launchId) {
            return@synchronized false
        }
        val normalizedInstance = instanceId.trim()
        if (pending.instanceId != null && normalizedInstance.isNotEmpty() && pending.instanceId != normalizedInstance) {
            return@synchronized false
        }
        if (pending.nativeTaskId != null && pending.nativeTaskId != nativeTaskId) {
            return@synchronized false
        }
        val paramBattleConfig = if (mode == "Battle") {
            (root["launcher"] as? JsonObject)?.strVal("battle_config")
        } else {
            null
        }
        active = pending.copy(
            presetId = pending.presetId ?: paramBattleConfig,
            instanceId = normalizedInstance.ifEmpty { pending.instanceId },
            nativeTaskId = nativeTaskId,
        )
        armed = null
        true
    }

    /** Applies a single `TaskEvents` JSON event from `FgaRunAction` to [store] if this run is tracked. */
    fun onEvent(
        instanceId: String,
        nativeTaskId: Long,
        event: JsonObject,
        store: OverlayOptionsStore,
    ): OverlayConsumptionDelta {
        val target: Pair<TrackedRun, OverlayConsumptionDelta> = synchronized(lock) {
            val current = active ?: return OverlayConsumptionDelta()
            val normalizedInstance = instanceId.trim()
            if (current.instanceId != null && normalizedInstance.isNotEmpty() && current.instanceId != normalizedInstance) {
                return OverlayConsumptionDelta()
            }
            if (current.nativeTaskId != null && current.nativeTaskId != nativeTaskId) {
                return OverlayConsumptionDelta()
            }
            val eventName = event.strVal("event").orEmpty()
            val payload = event["payload"] as? JsonObject ?: return OverlayConsumptionDelta()

            // If the event carries a launchId (on envelope or payload), enforce strict identity match.
            val eventLaunchId = event.strVal("launchId") ?: payload.strVal("launchId")
            if (eventLaunchId != null && eventLaunchId != current.launchId) {
                return OverlayConsumptionDelta()
            }

            var dRefills = 0
            var dRuns = 0
            var dMats = 0
            var dCeDrops = 0
            var dFp = 0

            fun advanceRefills(reported: Int?) {
                if (reported != null && reported > current.lastRefills) {
                    dRefills += reported - current.lastRefills
                    current.lastRefills = reported
                }
            }

            fun advanceRuns(reported: Int?) {
                if (reported != null && reported > current.lastRuns) {
                    dRuns += reported - current.lastRuns
                    current.lastRuns = reported
                }
            }

            fun advanceMats(reported: Int?) {
                if (reported != null && reported > current.lastMats) {
                    dMats += reported - current.lastMats
                    current.lastMats = reported
                }
            }

            fun advanceCeDrops(reported: Int?) {
                if (reported != null && reported > current.lastCeDrops) {
                    dCeDrops += reported - current.lastCeDrops
                    current.lastCeDrops = reported
                }
            }

            fun advanceFp(reported: Int?) {
                if (reported != null && reported > current.lastFpSummons) {
                    dFp += reported - current.lastFpSummons
                    current.lastFpSummons = reported
                }
            }

            when (eventName) {
                "resourceConsumption" -> {
                    val eventMode = payload.strVal("mode")
                    val eventServer = payload.strVal("server")
                    if ((eventMode == null || eventMode == current.mode) &&
                        (eventServer == null || eventServer == current.server)
                    ) {
                        current.seenUnifiedEvent = true
                        advanceRefills(payload.intVal("refills"))
                        advanceRuns(payload.intVal("completedRuns"))
                        advanceMats(payload.intVal("materials"))
                        advanceCeDrops(payload.intVal("ceDrops"))
                        advanceFp(payload.intVal("fpSummons"))
                    }
                }
                "notify" -> {
                    when (payload.strVal("code").orEmpty()) {
                        "BetweenRuns" -> {
                            advanceRefills(payload.intVal("refills"))
                            advanceRuns(payload.intVal("runs"))
                            advanceCeDrops(payload.intVal("ceDrops"))
                        }
                        "CEDropped" -> {
                            // Legacy fallback only when unified `resourceConsumption` hasn't reported multi-CE counts.
                            if (!current.seenUnifiedEvent) {
                                advanceCeDrops(current.lastCeDrops + 1)
                            }
                        }
                    }
                }
                "betweenRunsBoundary" -> {
                    advanceRuns(payload.intVal("completedRuns"))
                }
                "finished" -> {
                    val details = payload["details"] as? JsonObject
                    val battle = details?.get("battle") as? JsonObject
                    if (battle != null) {
                        advanceRefills(battle.intVal("refills"))
                        advanceRuns(battle.intVal("runs"))
                        advanceCeDrops(battle.intVal("ceDrops"))
                        val materialsObj = battle["materials"] as? JsonObject
                        if (materialsObj != null) {
                            val totalMats = materialsObj.values.sumOf { elem ->
                                (elem as? JsonPrimitive)?.intOrNull?.coerceAtLeast(0) ?: 0
                            }
                            advanceMats(totalMats)
                        }
                    }
                    if (current.mode == "FP") {
                        advanceFp(details?.intVal("fpSummons") ?: details?.intVal("count"))
                    }
                }
            }

            current to OverlayConsumptionDelta(
                refills = dRefills,
                runs = dRuns,
                materials = dMats,
                ceDrops = dCeDrops,
                fpSummons = dFp,
            )
        }

        val (tracked, delta) = target
        if (!delta.isEmpty) {
            store.applyConsumptionDelta(tracked.server, tracked.mode, delta, presetId = tracked.presetId)
        }
        return delta
    }

    /** Clears active tracking when `NativeFgaBridge.run(...)` exits. */
    fun onNativeRunEnded(instanceId: String, nativeTaskId: Long) = synchronized(lock) {
        val current = active ?: return@synchronized
        val instanceMatches = current.instanceId == null || instanceId.isBlank() || current.instanceId == instanceId.trim()
        val taskMatches = current.nativeTaskId == null || current.nativeTaskId == nativeTaskId
        if (instanceMatches && taskMatches) {
            active = null
        }
    }

    fun activeLaunchId(): String? = synchronized(lock) { active?.launchId }
    fun armedLaunchId(): String? = synchronized(lock) { armed?.launchId }

    private fun JsonObject.strVal(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

    private fun JsonObject.intVal(key: String): Int? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()
}
