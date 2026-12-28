package io.github.heptagon196.fgaa

import android.app.KeyguardManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiInfo
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import com.sun.jna.Pointer
import java.net.Inet4Address
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import io.github.fate_grand_automata.scripts.enums.GameServers
import io.github.fate_grand_automata.scripts.enums.RefillResourceEnum
import io.github.fate_grand_automata.scripts.models.AutoSkillCommand
import io.github.fgaa.host.AgentControlFrame
import io.github.fgaa.host.BattlePatchValidator
import io.github.fgaa.host.BattlePreferences
import io.github.fgaa.host.ControlCommandResult
import io.github.fgaa.host.FgaRunAction
import io.github.fgaa.host.MaaActionDispatcher
import io.github.fgaa.host.MaaRuntime
import io.github.fgaa.host.NavigationRpcHandler
import io.github.fgaa.host.QuestNavigationTarget
import io.github.fgaa.host.RunPreferences
import io.github.fgaa.host.ScriptStopReasons
import io.github.heptagon196.fgaa.overlay.OverlayConsumptionTracker
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Explicit confirmation lifecycle for stop-after-run toggle (Astra P1 #14). */
internal enum class StopAfterRunState {
    IDLE,
    REQUESTED,
    APPLIED,
}

/** Terminal outcome of the last real executable run (excludes `Detect`, Astra P2 #23). */
internal data class OverlayRunOutcome(
    val runId: String,
    val taskId: Long,
    val mode: String,
    val status: String,
    val reason: String,
    val detailMessage: String? = null,
    val abnormal: Boolean,
)

/** Thread-safe immutable snapshot of live run progress rendered by Android floating controls. */
internal data class OverlayLiveStatus(
    val taskId: Long = 0L,
    val runEpoch: Long = 0L,
    val runId: String = "",
    val mode: String = "",
    val completedRuns: Int = 0,
    val refills: Int = 0,
    val ceDrops: Int = 0,
    val seenUnifiedConsumption: Boolean = false,
    val stopAfterRun: Boolean = false,
    val stopAfterRunState: StopAfterRunState = StopAfterRunState.IDLE,
    val isBattleMode: Boolean = false,
    val activePhase: String = "idle",
    val lastStopReason: String = "",
)

/**
 * Pure JVM-testable atomic store for [OverlayLiveStatus] and [lastExecutableOutcome] (Astra P1 #14 & P2 #23).
 * Keyed by `(taskId, runEpoch)` and mutated strictly via `AtomicReference.updateAndGet` so concurrent
 * engine event threads and main-thread toggle taps can NEVER clobber each other or contaminate another task.
 */
internal class OverlayLiveStatusStore {
    private val statusRef = AtomicReference(OverlayLiveStatus())
    private val lastOutcomeRef = AtomicReference<OverlayRunOutcome?>(null)

    fun currentStatus(): OverlayLiveStatus = statusRef.get()
    fun lastExecutableOutcome(): OverlayRunOutcome? = lastOutcomeRef.get()

    fun beginRun(taskId: Long, runEpoch: Long, parameter: String): OverlayLiveStatus {
        val initial = OverlayLiveStatusReducer.initialForParameter(parameter, taskId = taskId, runEpoch = runEpoch)
        statusRef.set(initial)
        return initial
    }

    fun markStopAfterRunRequested(taskId: Long, runEpoch: Long, enabled: Boolean): OverlayLiveStatus =
        statusRef.updateAndGet { current ->
            if (current.taskId != taskId || (runEpoch > 0L && current.runEpoch != runEpoch)) {
                current
            } else {
                current.copy(
                    stopAfterRun = enabled,
                    stopAfterRunState = if (enabled) StopAfterRunState.REQUESTED else StopAfterRunState.IDLE,
                )
            }
        }

    fun applyEvent(
        taskId: Long,
        runEpoch: Long,
        isDetection: Boolean,
        event: JsonObject,
    ): Pair<OverlayLiveStatus, OverlayLiveStatus> {
        var previous = statusRef.get()
        val updated = statusRef.updateAndGet { current ->
            previous = current
            if (current.taskId != taskId || (runEpoch > 0L && current.runEpoch != runEpoch)) {
                current
            } else {
                OverlayLiveStatusReducer.applyEvent(current, event)
            }
        }
        val eventName = (event["event"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (!isDetection && eventName == "finished") {
            val payload = event["payload"] as? JsonObject
            val status = (payload?.get("status") as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            val reason = (payload?.get("reason") as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            val details = payload?.get("details") as? JsonObject
            val detailMessage = (details?.get("message") as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            val runId = ((event["runId"] ?: payload?.get("runId")) as? JsonPrimitive)?.contentOrNull?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: "task-$taskId-$runEpoch"
            val mode = (payload?.get("mode") as? JsonPrimitive)?.contentOrNull?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: updated.mode.ifBlank { if (updated.isBattleMode) "Battle" else "Unknown" }
            val abnormal = !ScriptStopReasons.isNormalStopReason(reason, status.ifEmpty { null })
            lastOutcomeRef.set(
                OverlayRunOutcome(
                    runId = runId,
                    taskId = taskId,
                    mode = mode,
                    status = status.ifEmpty { "finished" },
                    reason = reason,
                    detailMessage = detailMessage,
                    abnormal = abnormal,
                ),
            )
        }
        return previous to updated
    }

    /** Records an abnormal/interrupted outcome if a non-detection task exited without emitting `finished`. */
    fun finishRun(
        taskId: Long,
        runEpoch: Long,
        isDetection: Boolean,
        fallbackReason: String,
        fallbackStatus: String,
        receivedFinishedEvent: Boolean,
    ) {
        if (!isDetection && !receivedFinishedEvent && fallbackReason.isNotBlank()) {
            val cur = statusRef.get()
            val abnormal = !ScriptStopReasons.isNormalStopReason(fallbackReason, fallbackStatus.ifEmpty { null })
            lastOutcomeRef.set(
                OverlayRunOutcome(
                    runId = "task-$taskId-$runEpoch",
                    taskId = taskId,
                    mode = cur.mode.ifBlank { if (cur.isBattleMode) "Battle" else "Unknown" },
                    status = fallbackStatus.ifEmpty { "failed" },
                    reason = fallbackReason,
                    detailMessage = null,
                    abnormal = abnormal,
                ),
            )
        }
        val preservedStopReason = lastOutcomeRef.get()?.reason.orEmpty()
        statusRef.updateAndGet { current ->
            if (current.taskId == taskId && (runEpoch <= 0L || current.runEpoch == runEpoch)) {
                OverlayLiveStatus(lastStopReason = preservedStopReason)
            } else {
                current
            }
        }
    }
}

/**
 * Pure JVM-testable reducer parsing `FgaRunAction` / `TaskEvents` JSON events into [OverlayLiveStatus].
 * Lives outside [NativeFgaBridge] so unit tests can exercise it without triggering `System.loadLibrary`.
 */
internal object OverlayLiveStatusReducer {
    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

    private fun JsonObject.int(key: String): Int? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull

    private fun JsonObject.obj(key: String): JsonObject? =
        this[key] as? JsonObject

    fun initialForParameter(parameter: String, taskId: Long = 0L, runEpoch: Long = 0L): OverlayLiveStatus {
        val root = runCatching { Json.parseToJsonElement(parameter) as? JsonObject }.getOrNull()
        val mode = root?.str("mode").orEmpty()
        return OverlayLiveStatus(
            taskId = taskId,
            runEpoch = runEpoch,
            mode = mode,
            isBattleMode = mode == "Battle",
            activePhase = mode.ifEmpty { "running" },
        )
    }

    fun applyEvent(current: OverlayLiveStatus, event: JsonObject): OverlayLiveStatus {
        val eventName = event.str("event").orEmpty()
        val payload = event.obj("payload")
        return when (eventName) {
            "started" -> {
                val effectiveMode = payload?.str("mode") ?: current.mode
                val runId = event.str("runId") ?: payload?.str("runId") ?: current.runId
                current.copy(
                    runId = runId,
                    mode = effectiveMode,
                    completedRuns = 0,
                    refills = 0,
                    ceDrops = 0,
                    seenUnifiedConsumption = false,
                    stopAfterRun = false,
                    stopAfterRunState = StopAfterRunState.IDLE,
                    isBattleMode = effectiveMode == "Battle" || current.isBattleMode,
                    activePhase = effectiveMode.ifEmpty { "running" },
                    lastStopReason = "",
                )
            }
            "runOptions" -> {
                val stopAfter = payload?.bool("stopAfterRun")
                if (stopAfter != null) {
                    current.copy(
                        stopAfterRun = stopAfter,
                        stopAfterRunState = if (stopAfter) StopAfterRunState.APPLIED else StopAfterRunState.IDLE,
                    )
                } else {
                    current
                }
            }
            "runState" -> {
                val stateText = payload?.str("state")
                if (stateText != null) current.copy(activePhase = stateText) else current
            }
            "resourceConsumption" -> {
                val runs = payload?.int("completedRuns")
                val refills = payload?.int("refills")
                val ceDrops = payload?.int("ceDrops")
                val payloadMode = payload?.str("mode")
                current.copy(
                    mode = payloadMode ?: current.mode,
                    seenUnifiedConsumption = true,
                    completedRuns = if (runs != null) maxOf(current.completedRuns, runs) else current.completedRuns,
                    refills = if (refills != null) maxOf(current.refills, refills) else current.refills,
                    ceDrops = if (ceDrops != null) maxOf(current.ceDrops, ceDrops) else current.ceDrops,
                )
            }
            "betweenRunsBoundary" -> {
                val runs = payload?.int("completedRuns")
                val phase = payload?.str("phase")
                current.copy(
                    completedRuns = if (runs != null) maxOf(current.completedRuns, runs) else current.completedRuns,
                    activePhase = phase ?: current.activePhase,
                )
            }
            "notify" -> {
                val code = payload?.str("code").orEmpty()
                when (code) {
                    "BetweenRuns" -> current.copy(
                        completedRuns = maxOf(current.completedRuns, payload?.int("runs") ?: current.completedRuns),
                        refills = maxOf(current.refills, payload?.int("refills") ?: current.refills),
                        ceDrops = maxOf(current.ceDrops, payload?.int("ceDrops") ?: current.ceDrops),
                        activePhase = "battle",
                    )
                    "CEDropped" -> current.copy(
                        // Guard against double-counting when engine already reported exact count via `resourceConsumption`.
                        ceDrops = if (current.seenUnifiedConsumption) current.ceDrops else current.ceDrops + 1,
                        activePhase = "battle",
                    )
                    "WaitForAPRegen" -> current.copy(activePhase = "ap_regen")
                    else -> current
                }
            }
            "log" -> {
                val code = payload?.str("code").orEmpty()
                val nextPhase = when {
                    code.startsWith("Navigation") -> "navigation"
                    code.startsWith("ExtendedSupport") -> "support"
                    code == "ConditionalBattlePaused" -> "attention"
                    code in setOf("ClickingNPs", "ClickingCards", "ConditionalBattleCompleted") -> "battle"
                    else -> null
                }
                if (nextPhase != null) current.copy(activePhase = nextPhase) else current
            }
            "finished" -> {
                val status = payload?.str("status").orEmpty().ifEmpty { "finished" }
                val detailMessage = payload?.obj("details")?.str("message")
                val reason = payload?.str("reason") ?: detailMessage.orEmpty()
                current.copy(
                    activePhase = status,
                    lastStopReason = reason,
                )
            }
            else -> current
        }
    }
}

/** Pure JVM-testable trim-memory decision produced by [AndroidMemoryPressurePolicy]. */
internal data class TrimMemoryDecision(
    val trimRustIdleCaches: Boolean,
    val trimAvatarVisionIdleCache: Boolean,
    val trimAvatarVisionNonBattlePartitions: Boolean = false,
    val trimIdleOcrRuntime: Boolean = false,
)

/**
 * Pure JVM-testable policy for Android `ComponentCallbacks2.onTrimMemory` / `onLowMemory`.
 * Lives outside [NativeFgaBridge] so unit tests never trigger `System.loadLibrary("mxu_lib")`.
 *
 * Uses explicit Android `ComponentCallbacks2` level constants so behavior is identical on
 * Android <14 and Android 14+ (where `TRIM_MEMORY_RUNNING_*` were deprecated).
 *
 * On Android < 14, an active Foreground Service (`LocalShizukuService` / `VirtualDisplayService` /
 * `LocalCaptureService`) receives `TRIM_MEMORY_RUNNING_LOW (10)` and `TRIM_MEMORY_RUNNING_CRITICAL (15)`
 * under 4 GB system pressure instead of `TRIM_MEMORY_BACKGROUND (40)`:
 * - `RUNNING_LOW (10)`: trim Rust idle caches + idle standalone OCR runtime + Scudo purge.
 * - `RUNNING_CRITICAL (15)` / `BACKGROUND (40)+`: trim Rust idle caches (including `INDEX_STORE` +
 *   idle `MaaResource` OCR), idle standalone OCR runtime, and full idle `AvatarVision` ORT runtime
 *   (safe during active tasks thanks to B6 `withActiveRuntime` ref-counting).
 * - `UI_HIDDEN (20)`: trim Rust idle lookup + idle standalone OCR + non-battle Vision partitions.
 */
internal object AndroidMemoryPressurePolicy {
    const val TRIM_MEMORY_RUNNING_MODERATE = 5
    const val TRIM_MEMORY_RUNNING_LOW = 10
    const val TRIM_MEMORY_RUNNING_CRITICAL = 15
    const val TRIM_MEMORY_UI_HIDDEN = 20
    const val TRIM_MEMORY_BACKGROUND = 40
    const val TRIM_MEMORY_MODERATE = 60
    const val TRIM_MEMORY_COMPLETE = 80

    fun shouldTrimIdleCaches(level: Int, taskRunning: Boolean): Boolean =
        level >= TRIM_MEMORY_RUNNING_LOW

    fun evaluate(level: Int, taskRunning: Boolean): TrimMemoryDecision {
        val trimRust = shouldTrimIdleCaches(level, taskRunning)
        val trimOcr = trimRust
        // B6: AvatarVisionService scopes activeRefCount strictly to in-flight inference calls
        // (withActiveRuntime), so evictIdleSharedCache() is safe on RUNNING_CRITICAL (15) and
        // TRIM_MEMORY_BACKGROUND (40)+ even while an automation task is running.
        val trimVision = level == TRIM_MEMORY_RUNNING_CRITICAL || level >= TRIM_MEMORY_BACKGROUND
        val trimNonBattle = !trimVision && level >= TRIM_MEMORY_UI_HIDDEN
        return TrimMemoryDecision(
            trimRustIdleCaches = trimRust,
            trimAvatarVisionIdleCache = trimVision,
            trimAvatarVisionNonBattlePartitions = trimNonBattle,
            trimIdleOcrRuntime = trimOcr,
        )
    }
}

/**
 * Coalescing asynchronous memory-pressure dispatcher:
 * - Deduplicates rapid identical/lower-level callbacks (e.g. Application `ComponentCallbacks2`
 *   and `MainActivity.onTrimMemory` both firing for the same event) within [coalesceWindowMs].
 * - Never suppresses escalating levels (e.g. `UI_HIDDEN` followed by `COMPLETE`) or a transition
 *   from active task to idle.
 * - Executes JNI + AvatarVision cache eviction strictly off the caller/main thread via [submitAsync].
 * - Guards against [UnsatisfiedLinkError] and runtime errors so JVM tests and partial builds never crash.
 */
internal class MemoryPressureDispatcher(
    private val coalesceWindowMs: Long = DEFAULT_COALESCE_WINDOW_MS,
    private val clockMs: () -> Long,
    private val isTaskRunning: () -> Boolean,
    private val submitAsync: (Runnable) -> Unit,
    private val notifyRustTrim: (Int) -> Boolean,
    private val evictIdleAvatarVision: () -> Int = { 0 },
    private val evictNonBattleAvatarVision: () -> Int = { 0 },
    private val evictIdleOcrRuntime: () -> Int = { 0 },
    private val purgeNativeHeap: () -> Boolean = { false },
    private val onLog: (String, Throwable?) -> Unit = { _, _ -> },
) {
    private val gateLock = Any()
    private var lastDispatchedAtMs: Long = Long.MIN_VALUE
    private var lastDispatchedLevel: Int = Int.MIN_VALUE
    private var lastDispatchedTaskRunning: Boolean = false

    fun dispatch(level: Int): Boolean {
        val taskRunningSnapshot = isTaskRunning()
        if (!AndroidMemoryPressurePolicy.shouldTrimIdleCaches(level, taskRunningSnapshot)) {
            return false
        }
        val now = clockMs()
        synchronized(gateLock) {
            val withinWindow = lastDispatchedAtMs != Long.MIN_VALUE &&
                now >= lastDispatchedAtMs &&
                (now - lastDispatchedAtMs) < coalesceWindowMs
            val taskJustBecameIdle = lastDispatchedTaskRunning && !taskRunningSnapshot
            if (withinWindow && level <= lastDispatchedLevel && !taskJustBecameIdle) {
                return false
            }
            lastDispatchedAtMs = now
            lastDispatchedLevel = level
            lastDispatchedTaskRunning = taskRunningSnapshot
        }
        submitAsync(
            Runnable {
                val runningNow = isTaskRunning()
                val decision = AndroidMemoryPressurePolicy.evaluate(level, runningNow)
                var rustEvicted = false
                if (decision.trimRustIdleCaches) {
                    rustEvicted = try {
                        notifyRustTrim(level)
                    } catch (linkError: UnsatisfiedLinkError) {
                        onLog("notifyTrimMemory JNI symbol unavailable for level=$level", linkError)
                        false
                    } catch (error: Throwable) {
                        onLog("notifyTrimMemory failed for level=$level", error)
                        false
                    }
                }
                var visionEvicted = 0
                if (decision.trimAvatarVisionIdleCache) {
                    visionEvicted = try {
                        evictIdleAvatarVision()
                    } catch (error: Throwable) {
                        onLog("AvatarVision idle cache eviction failed for level=$level", error)
                        0
                    }
                } else if (decision.trimAvatarVisionNonBattlePartitions) {
                    visionEvicted = try {
                        evictNonBattleAvatarVision()
                    } catch (error: Throwable) {
                        onLog("AvatarVision non-battle partition eviction failed for level=$level", error)
                        0
                    }
                }
                val ocrEvicted = if (decision.trimIdleOcrRuntime ||
                    decision.trimAvatarVisionIdleCache ||
                    decision.trimAvatarVisionNonBattlePartitions
                ) {
                    try {
                        evictIdleOcrRuntime()
                    } catch (error: Throwable) {
                        onLog("MaaOcrService idle eviction failed for level=$level", error)
                        0
                    }
                } else {
                    0
                }
                val heapPurged = if (rustEvicted || visionEvicted > 0 || ocrEvicted > 0 ||
                    level >= AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_LOW
                ) {
                    try {
                        purgeNativeHeap()
                    } catch (_: UnsatisfiedLinkError) {
                        false
                    } catch (error: Throwable) {
                        onLog("purgeNativeHeap failed for level=$level", error)
                        false
                    }
                } else {
                    false
                }
                onLog(
                    "TrimMemory level=$level taskRunning=$runningNow rustEvicted=$rustEvicted visionEvicted=$visionEvicted ocrEvicted=$ocrEvicted heapPurged=$heapPurged",
                    null,
                )
            },
        )
        return true
    }

    companion object {
        const val DEFAULT_COALESCE_WINDOW_MS = 250L
    }
}

/** Pure JVM-testable network fingerprint payload returned by [NativeFgaBridge.currentNetworkFingerprintJson]. */
internal data class NetworkFingerprintResult(
    val ok: Boolean,
    val transport: String,
    val fingerprint: String,
    val networkLabel: String,
    val wifiName: String? = null,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        put("transport", transport)
        put("fingerprint", fingerprint)
        put("networkLabel", networkLabel)
        wifiName?.takeIf { it.isNotBlank() }?.let { put("wifiName", it) }
    }.toString()
}

/**
 * Pure JVM-testable builder for Android LAN/network binding fingerprints.
 * Lives outside [NativeFgaBridge] so unit tests never trigger `System.loadLibrary("mxu_lib")`.
 */
internal object AndroidNetworkFingerprint {
    private val UNKNOWN_SSIDS = setOf("<unknown ssid>", "0x", "unknown ssid")
    private val PLACEHOLDER_BSSIDS = setOf("02:00:00:00:00:00", "00:00:00:00:00:00")

    fun noActiveNetwork(): NetworkFingerprintResult =
        NetworkFingerprintResult(
            ok = false,
            transport = "none",
            fingerprint = "",
            networkLabel = "",
        )

    fun ipv4SubnetPrefix(addressBytes: ByteArray, prefixLength: Int): String? {
        if (addressBytes.size != 4) return null
        val clampedPrefix = prefixLength.coerceIn(0, 32)
        val ipInt = ((addressBytes[0].toInt() and 0xFF) shl 24) or
            ((addressBytes[1].toInt() and 0xFF) shl 16) or
            ((addressBytes[2].toInt() and 0xFF) shl 8) or
            (addressBytes[3].toInt() and 0xFF)
        val mask = if (clampedPrefix == 0) 0 else (-1 shl (32 - clampedPrefix))
        val net = ipInt and mask
        val a = (net ushr 24) and 0xFF
        val b = (net ushr 16) and 0xFF
        val c = (net ushr 8) and 0xFF
        val d = net and 0xFF
        return "$a.$b.$c.$d/$clampedPrefix"
    }

    fun sanitizeWifiSsid(rawSsid: String?): String? {
        val trimmed = rawSsid?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val unquoted = if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
            trimmed.substring(1, trimmed.length - 1).trim()
        } else {
            trimmed
        }
        if (unquoted.isEmpty()) return null
        if (unquoted.lowercase(java.util.Locale.ROOT) in UNKNOWN_SSIDS) return null
        return unquoted
    }

    fun sanitizeWifiBssid(rawBssid: String?): String? {
        val normalized = rawBssid?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty()
        if (normalized.isEmpty() || normalized in PLACEHOLDER_BSSIDS) return null
        return normalized
    }

    fun sha256Hex(input: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append("0123456789abcdef"[v ushr 4])
            sb.append("0123456789abcdef"[v and 0x0F])
        }
        return sb.toString()
    }

    fun buildNetworkFingerprint(
        transport: String,
        interfaceName: String?,
        ipv4Subnets: Collection<String>,
        ipv4Gateways: Collection<String>,
        ipv4DnsServers: Collection<String>,
        rawWifiSsid: String? = null,
        rawWifiBssid: String? = null,
    ): NetworkFingerprintResult {
        val normalizedTransport = when (transport.trim().lowercase(java.util.Locale.ROOT)) {
            "wifi", "ethernet", "cellular", "vpn", "other" -> transport.trim().lowercase(java.util.Locale.ROOT)
            else -> "other"
        }
        val iface = interfaceName?.trim()?.takeIf { it.isNotEmpty() } ?: "unknown"
        val sortedSubnets = ipv4Subnets.map { it.trim() }.filter { it.isNotEmpty() }.distinct().sorted()
        val sortedGateways = ipv4Gateways.map { it.trim() }.filter { it.isNotEmpty() }.distinct().sorted()
        val sortedDns = ipv4DnsServers.map { it.trim() }.filter { it.isNotEmpty() }.distinct().sorted()
        val cleanSsid = sanitizeWifiSsid(rawWifiSsid)
        val cleanBssid = sanitizeWifiBssid(rawWifiBssid)

        val parts = mutableListOf(normalizedTransport, iface)
        if (sortedSubnets.isNotEmpty()) {
            parts += sortedSubnets.joinToString(",")
        }
        if (sortedGateways.isNotEmpty()) {
            parts += "gw=${sortedGateways.joinToString(",")}"
        }
        if (sortedDns.isNotEmpty()) {
            parts += "dns=${sortedDns.joinToString(",")}"
        }
        if (cleanSsid != null || cleanBssid != null) {
            parts += "wifi=${sha256Hex("${cleanSsid.orEmpty()}|${cleanBssid.orEmpty()}")}"
        }

        val transportDisplay = when (normalizedTransport) {
            "wifi" -> "Wi-Fi"
            "ethernet" -> "Ethernet"
            "cellular" -> "Cellular"
            "vpn" -> "VPN"
            else -> "Network"
        }
        val firstSubnet = sortedSubnets.firstOrNull()
        val label = when {
            cleanSsid != null && firstSubnet != null -> "$transportDisplay ($cleanSsid · $firstSubnet)"
            cleanSsid != null -> "$transportDisplay ($cleanSsid)"
            firstSubnet != null -> "$transportDisplay ($firstSubnet)"
            iface != "unknown" -> "$transportDisplay ($iface)"
            else -> transportDisplay
        }

        return NetworkFingerprintResult(
            ok = true,
            transport = normalizedTransport,
            fingerprint = parts.joinToString(":"),
            networkLabel = label,
            wifiName = cleanSsid,
        )
    }
}

/** Pure JVM-testable device & capture health snapshot returned by [NativeFgaBridge.deviceHealthDirectJson]. */
internal data class AndroidDeviceHealthSnapshot(
    val ok: Boolean = true,
    val screenOn: Boolean? = null,
    val keyguardLocked: Boolean? = null,
    val batteryPercent: Int? = null,
    val isCharging: Boolean? = null,
    val temperatureC: Double? = null,
    val transportKind: String? = null,
    val displayId: Int? = null,
    val gameProcessAlive: Boolean? = null,
    val captureHealthState: String? = null,
    val virtualInputFaulted: Boolean = false,
    val blackFrameDetected: Boolean = false,
    val consecutiveBlackFrames: Int = 0,
    val screensaverActive: Boolean = false,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        if (screenOn != null) put("screenOn", screenOn) else put("screenOn", JsonNull)
        if (keyguardLocked != null) put("keyguardLocked", keyguardLocked) else put("keyguardLocked", JsonNull)
        if (batteryPercent != null) put("batteryPercent", batteryPercent) else put("batteryPercent", JsonNull)
        if (isCharging != null) put("isCharging", isCharging) else put("isCharging", JsonNull)
        if (temperatureC != null) put("temperatureC", temperatureC) else put("temperatureC", JsonNull)
        if (transportKind != null) put("transportKind", transportKind) else put("transportKind", JsonNull)
        if (displayId != null) put("displayId", displayId) else put("displayId", JsonNull)
        if (gameProcessAlive != null) put("gameProcessAlive", gameProcessAlive) else put("gameProcessAlive", JsonNull)
        if (captureHealthState != null) put("captureHealthState", captureHealthState) else put("captureHealthState", JsonNull)
        put("virtualInputFaulted", virtualInputFaulted)
        put("blackFrameDetected", blackFrameDetected)
        put("consecutiveBlackFrames", consecutiveBlackFrames)
        put("screensaverActive", screensaverActive)
    }.toString()
}

/** Pure JVM-testable release-display result returned by [NativeFgaBridge.releaseDisplayDirectJson]. */
internal data class AndroidReleaseDisplayResult(
    val ok: Boolean,
    val released: Boolean,
    val previousDisplayId: Int? = null,
    val message: String,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        put("released", released)
        if (previousDisplayId != null) put("previousDisplayId", previousDisplayId) else put("previousDisplayId", JsonNull)
        put("message", message)
    }.toString()
}

/** Normalizes [CaptureHealthState] enum names to concise lowercase wire values. */
internal fun normalizeCaptureHealthState(raw: String?): String? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    return when (trimmed.uppercase(java.util.Locale.ROOT)) {
        CaptureHealthState.HEALTHY_ACTIVE.name -> "active"
        CaptureHealthState.STATIC_SCREEN_VALID.name -> "static_valid"
        CaptureHealthState.WAITING_FIRST_FRAME.name -> "waiting_first_frame"
        CaptureHealthState.STALE_NO_FRAMES.name -> "stale_no_frames"
        CaptureHealthState.PERMISSION_DISCONNECTED.name -> "permission_disconnected"
        CaptureHealthState.GAME_EXITED.name -> "game_exited"
        CaptureHealthState.DISCONNECTED.name -> "disconnected"
        else -> trimmed.lowercase(java.util.Locale.ROOT)
    }
}

/**
 * Pure JVM-testable formatter for failed/abnormal `FGAA_RUN` terminal outcomes and agent exceptions.
 * Lives outside [NativeFgaBridge] so unit tests never trigger `System.loadLibrary("mxu_lib")`.
 */
internal object NativeRunOutcomeLogger {
    private const val MAX_DETAIL_LEN = 320

    private fun JsonObject.nonBlankString(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

    /**
     * Returns a sanitized log line when a `"finished"` event represents a failure/error or abnormal
     * termination, or `null` for normal completions/user stops.
     */
    fun formatFinishedFailureLog(
        taskId: Long,
        event: JsonObject,
        isDetection: Boolean = false,
        fallbackMode: String? = null,
    ): String? {
        if (event.nonBlankString("event") != "finished") return null
        val payload = event["payload"] as? JsonObject ?: return null
        val status = payload.nonBlankString("status").orEmpty()
        val reason = payload.nonBlankString("reason").orEmpty()
        val isExplicitFailure = status.equals("failed", ignoreCase = true) ||
            status.equals("error", ignoreCase = true)
        val isAbnormal = isExplicitFailure ||
            (!isDetection && !ScriptStopReasons.isNormalStopReason(reason, status.ifEmpty { null }))
        if (!isAbnormal) return null

        val mode = payload.nonBlankString("mode")
            ?: fallbackMode?.trim()?.takeIf { it.isNotEmpty() }
            ?: if (isDetection) "Detect" else "Unknown"
        val details = payload["details"] as? JsonObject
        val incident = (details?.get("incident") as? JsonObject) ?: (payload["incident"] as? JsonObject)
        val exceptionClass = details?.nonBlankString("exceptionClass")
            ?: details?.nonBlankString("errorClass")
            ?: details?.nonBlankString("exception")
            ?: details?.nonBlankString("type")
        val rawDetail = details?.nonBlankString("message")
            ?: details?.nonBlankString("detail")
            ?: details?.nonBlankString("error")
            ?: details?.nonBlankString("cause")
            ?: details?.nonBlankString("pauseReason")
            ?: details?.nonBlankString("stopReason")
            ?: incident?.nonBlankString("observed")
            ?: incident?.nonBlankString("observedSummary")
        val step = incident?.nonBlankString("firstAnomalyStep")

        return buildString {
            append("FGAA_RUN finished with failure taskId=").append(taskId)
            append(" mode=").append(mode)
            append(" status=").append(status.ifEmpty { "failed" })
            append(" reason=").append(reason.ifEmpty { "unknown" })
            if (!step.isNullOrBlank()) {
                append(" step=").append(FgaaLogRingBuffer.sanitizeMessage(step).take(64))
            }
            if (!exceptionClass.isNullOrBlank()) {
                append(" exception=").append(FgaaLogRingBuffer.sanitizeMessage(exceptionClass).take(128))
            }
            if (!rawDetail.isNullOrBlank()) {
                append(" detail=").append(FgaaLogRingBuffer.sanitizeMessage(rawDetail).take(MAX_DETAIL_LEN))
            }
        }
    }

    /** Formats an uncaught `dispatcher.callback("FGAA_RUN", ...)` error for logcat and ring buffer. */
    fun formatAgentErrorLog(taskId: Long, error: Throwable): String {
        val rawMsg = error.message?.trim().orEmpty()
        val sanitizedMsg = if (rawMsg.isNotEmpty()) {
            FgaaLogRingBuffer.sanitizeMessage(rawMsg).take(MAX_DETAIL_LEN)
        } else {
            ""
        }
        return buildString {
            append("FGAA_RUN agentError taskId=").append(taskId)
            append(" exception=").append(error.javaClass.name)
            if (sanitizedMsg.isNotEmpty()) {
                append(" detail=").append(sanitizedMsg)
            }
        }
    }
}

/** Called synchronously on Maa's worker; never post a borrowed context to the UI thread. */
object NativeFgaBridge {
    init { System.loadLibrary("mxu_lib") }
    private lateinit var nativeDirectory: File
    @Volatile private var maaLibraryDirectory: File? = null
    @Volatile private var avatarVisionDirectory: String? = null
    private lateinit var applicationContext: Context
    private val running = AtomicBoolean(false)
    private val executableRunning = AtomicBoolean(false)
    private val recordingActive = AtomicBoolean(false)
    @Volatile private var activeDetectionTaskId: Long = -1L
    @Volatile private var lastDetectionTaskId: Long = -1L
    private val launchGameLock = Any()
    @Volatile private var activeInstance: String? = null
    @Volatile var lastTaskPhase: String = "idle"; private set
    @Volatile var lastStopReason: String = ""; private set
    private val liveStatusStore = OverlayLiveStatusStore()
    private val overlayConsumptionTracker = OverlayConsumptionTracker()
    @Volatile private var overlayOptionsStore: OverlayOptionsStore? = null

    internal fun armCurrentPageLaunchTracking(
        launchId: String,
        server: String,
        mode: String,
        instanceId: String? = null,
        presetId: String? = null,
    ) {
        overlayConsumptionTracker.armLaunch(launchId, server, mode, instanceId, presetId)
    }

    internal fun bindCurrentPageLaunchTaskId(
        launchId: String,
        taskId: Long,
        instanceId: String? = null,
    ) {
        overlayConsumptionTracker.bindLaunchedTask(launchId, taskId, instanceId)
    }

    internal fun cancelArmedCurrentPageLaunch(launchId: String? = null) {
        overlayConsumptionTracker.cancelArmed(launchId)
    }

    private fun ensureOverlayOptionsStore(): OverlayOptionsStore? {
        overlayOptionsStore?.let { return it }
        if (!::applicationContext.isInitialized) return null
        return OverlayOptionsStore.shared(applicationContext).also { overlayOptionsStore = it }
    }
    private class ActiveControl(
        val instanceId: String,
        val taskId: Long,
        val runEpoch: Long,
        val action: FgaRunAction,
    ) {
        @Volatile var paused = false
        @Volatile var pending = false
        @Volatile var overlayHidden = false
    }
    @Volatile private var activeControl: ActiveControl? = null
    internal fun overlayLiveStatus(): OverlayLiveStatus = liveStatusStore.currentStatus()
    internal fun lastExecutableRunOutcome(): OverlayRunOutcome? = liveStatusStore.lastExecutableOutcome()
    fun setPaused(instanceId: String, taskId: Long, paused: Boolean): Boolean {
        val current = activeControl ?: return false
        if (current.instanceId != instanceId || !current.action.setPaused(taskId, paused)) return false
        RunControlsCoordinator.refresh()
        return true
    }
    fun pauseActiveTaskForGuard(): Boolean {
        val current = activeControl ?: return false
        if (current.paused) return true
        return setPaused(current.instanceId, current.taskId, true)
    }
    fun isPaused() = activeControl?.paused == true
    fun isOverlayHidden() = activeControl?.overlayHidden == true
    fun setStopAfterRun(instanceId: String, taskId: Long, enabled: Boolean): Boolean {
        val current = activeControl ?: return false
        if (current.instanceId != instanceId || !current.action.setStopAfterRun(taskId, enabled)) return false
        liveStatusStore.markStopAfterRunRequested(current.taskId, current.runEpoch, enabled)
        RunControlsCoordinator.refresh()
        return true
    }
    fun toggleStopAfterRun(): Boolean {
        val current = activeControl ?: return false
        val next = !liveStatusStore.currentStatus().stopAfterRun
        return setStopAfterRun(current.instanceId, current.taskId, next)
    }
    fun isPausePending() = activeControl?.pending == true
    fun togglePause() {
        val current = activeControl ?: return
        if (current.pending) return
        current.pending = true
        if (!setPaused(current.instanceId, current.taskId, !current.paused)) current.pending = false
        RunControlsCoordinator.refresh()
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            if (activeControl === current && current.pending) {
                current.pending = false
                RunControlsCoordinator.refresh()
            }
        }, 10000)
    }
    @Volatile private var installed = false
    private var memoryCallbacksRegistered = false
    private val memoryTrimExecutor: ExecutorService by lazy {
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "FGAA memory trim").apply { isDaemon = true }
        }
    }
    private val memoryPressureDispatcher = MemoryPressureDispatcher(
        clockMs = { SystemClock.elapsedRealtime() },
        isTaskRunning = { running.get() },
        submitAsync = { runnable -> memoryTrimExecutor.execute(runnable) },
        notifyRustTrim = { level -> notifyTrimMemory(level) },
        evictIdleAvatarVision = { evictIdleAvatarVisionSafely() },
        evictNonBattleAvatarVision = { evictNonBattleAvatarVisionSafely() },
        evictIdleOcrRuntime = { evictIdleOcrRuntimeSafely() },
        purgeNativeHeap = { purgeNativeHeapSafely() },
        onLog = { message, error ->
            if (error != null) {
                android.util.Log.w("FGAA", message, error)
            } else {
                android.util.Log.i("FGAA", message)
            }
        },
    )
    private val memoryCallbacks = object : ComponentCallbacks2 {
        override fun onConfigurationChanged(newConfig: Configuration) = Unit
        override fun onTrimMemory(level: Int) {
            onSystemTrimMemory(level)
        }
        @Deprecated("Deprecated in Android API 34")
        override fun onLowMemory() {
            onSystemLowMemory()
        }
    }

    private fun evictIdleAvatarVisionSafely(): Int = invokeAvatarVisionStaticInt("evictIdleSharedCache")

    private fun evictNonBattleAvatarVisionSafely(): Int = invokeAvatarVisionStaticInt("evictNonBattlePartitions")

    private fun evictIdleOcrRuntimeSafely(): Int =
        ProactiveBattleTrimExecutor.invokeReflectiveStaticInt(
            className = "io.github.fgaa.host.MaaOcrService",
            methodName = "evictIdleOcrRuntime",
            classLoader = NativeFgaBridge::class.java.classLoader,
        )

    private fun invokeAvatarVisionStaticInt(methodName: String): Int =
        ProactiveBattleTrimExecutor.invokeReflectiveStaticInt(
            className = "io.github.fgaa.host.vision.AvatarVisionService",
            methodName = methodName,
            classLoader = NativeFgaBridge::class.java.classLoader,
        )

    fun purgeNativeHeapSafely(): Boolean = try {
        purgeNativeHeap()
    } catch (_: UnsatisfiedLinkError) {
        false
    } catch (error: Throwable) {
        android.util.Log.w("FGAA", "purgeNativeHeap failed", error)
        false
    }

    fun nativeHeapAllocatorStatsJsonSafely(): String? = try {
        nativeHeapAllocatorStatsJson()
    } catch (_: UnsatisfiedLinkError) {
        null
    } catch (error: Throwable) {
        android.util.Log.w("FGAA", "nativeHeapAllocatorStatsJson failed", error)
        null
    }

    fun onSystemTrimMemory(level: Int) {
        if (!installed) return
        memoryPressureDispatcher.dispatch(level)
    }

    fun onSystemLowMemory() {
        onSystemTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_COMPLETE)
    }

    /**
     * Proactive battle-mode gentle memory trim (Item 1 + P2-7): runs off the main thread to evict
     * idle Rust Chaldea caches + non-battle AvatarVision partitions (or idle shared cache when idle)
     * + idle MaaOcrService runtime + WebView RAM cache, then purges Scudo dirty native heap pages.
     */
    fun onProactiveBattleMemoryTrim(onClearWebViewRamCache: (() -> Unit)? = null) {
        if (!installed) return
        memoryTrimExecutor.execute {
            val outcome = ProactiveBattleTrimExecutor.run(
                isTaskRunning = { running.get() },
                trimRust = {
                    try {
                        notifyProactiveBattleMemoryTrim()
                    } catch (_: UnsatisfiedLinkError) {
                        try {
                            notifyTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND)
                        } catch (_: UnsatisfiedLinkError) {
                            false
                        } catch (error: Throwable) {
                            android.util.Log.w("FGAA", "Proactive battle notifyTrimMemory fallback failed", error)
                            false
                        }
                    } catch (error: Throwable) {
                        android.util.Log.w("FGAA", "Proactive battle Rust trim failed", error)
                        false
                    }
                },
                evictNonBattleVision = { evictNonBattleAvatarVisionSafely() },
                evictIdleVision = { evictIdleAvatarVisionSafely() },
                evictIdleOcr = { evictIdleOcrRuntimeSafely() },
                clearWebViewRamCache = onClearWebViewRamCache,
                purgeNativeHeap = { purgeNativeHeapSafely() },
            )
            FgaaLog.i(outcome.summaryLog())
        }
    }

    /** Notifies Rust whether Android's UI WebView is attached or intentionally reclaimed (Item 6). */
    fun notifyWebViewLifecycleSafe(attached: Boolean, reclaimIntentional: Boolean) {
        if (!installed) return
        try {
            notifyWebViewLifecycle(attached, reclaimIntentional)
        } catch (_: UnsatisfiedLinkError) {
            // Native library without Item 6 JNI hook (e.g. JVM unit tests).
        } catch (error: Throwable) {
            android.util.Log.w("FGAA", "notifyWebViewLifecycle($attached, $reclaimIntentional) failed", error)
        }
    }

    fun isRecordingActive(): Boolean = recordingActive.get()

    fun isDetecting(): Boolean = activeDetectionTaskId >= 0L
    private fun effectiveMaaDirectory(): File =
        maaLibraryDirectory?.takeIf { File(it, "libMaaFramework.so").isFile } ?: nativeDirectory

    @Suppress("unused")
    fun setMaaLibraryDirectory(path: String): String = try {
        val dir = File(path.trim())
        check(dir.isDirectory && File(dir, "libMaaFramework.so").isFile) {
            "Invalid MaaFramework component directory: $path"
        }
        maaLibraryDirectory = dir
        ""
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    @Suppress("unused")
    fun setAvatarVisionDirectory(path: String): String = try {
        val trimmed = path.trim()
        avatarVisionDirectory = trimmed.ifEmpty { null }
        if (trimmed.isNotEmpty()) {
            System.setProperty("fgaa.avatarVisionDir", trimmed)
        } else {
            System.clearProperty("fgaa.avatarVisionDir")
        }
        ""
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    private fun syncAvatarVisionSystemProperties() {
        val effective = try {
            effectiveAvatarVisionDir()?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        } ?: avatarVisionDirectory
        if (effective != null) {
            avatarVisionDirectory = effective
            System.setProperty("fgaa.avatarVisionDir", effective)
        } else {
            System.clearProperty("fgaa.avatarVisionDir")
        }
        val bundled = try {
            bundledAvatarVisionDir()?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
        if (bundled != null) {
            System.setProperty("fgaa.avatarVisionBundledDir", bundled)
        } else {
            System.clearProperty("fgaa.avatarVisionBundledDir")
        }
    }

    @Suppress("unused")
    fun readBundledResource(path: String): ByteArray? {
        if (!path.startsWith("/fga/") || path.contains("..") || path.contains('\\')) return null
        return NativeFgaBridge::class.java.getResourceAsStream(path)?.use { it.readBytes() }
    }

    private val dispatcher by lazy {
        val dir = effectiveMaaDirectory()
        MaaRuntime(dir) // Validate the pinned ABI before accepting tasks.
        MaaActionDispatcher(dir)
    }
    private val gameAreaRecognition by lazy { io.github.fgaa.host.MaaGameAreaRecognition(effectiveMaaDirectory()) }
    private val gameAreaCallback by lazy {
        gameAreaRecognition.callback { android.util.Log.e("FGAA", "Game-area recognition failed", it) }
    }
    @Suppress("unused") // Resource registration from Rust; callback retained for the application lifetime.
    fun registerGameRecognition(resource: Long): Boolean {
        AndroidOpenCvRuntime.ensureLoaded()
        return gameAreaRecognition.register(resource, gameAreaCallback)
    }
    external fun recordingIdentity(instanceId: String): LongArray?
    external fun battleIdentity(instanceId: String): LongArray?
    private external fun bind(): Boolean
    private external fun emit(instanceId: String, line: String)
    private external fun requestStop(instanceId: String)
    external fun launcherPresets(): String?
    external fun overlayTask(): String?
    external fun stopOverlayTask(instance: String, taskId: Long)
    external fun launchPreset(revision: Long, id: String): String?
    external fun detectPage(revision: Long, server: String): String?
    external fun pollDetection(instance: String, taskId: Long, cancel: Boolean): String?
    external fun launchCurrentPage(revision: Long, id: String, options: String, launchId: String?): String?
    external fun loadBattleLauncherOptionsJson(presetId: String): String?
    external fun saveBattleLauncherOptionsJson(presetId: String, optionsJson: String): Boolean
    external fun applyBattleLauncherConsumptionJson(presetId: String, deltaJson: String): String?
    external fun aiProxyChat(requestJson: String): String
    external fun aiProxyCancel(requestId: String): Boolean
    external fun aiRegisterLoopbackTestProvider(payloadJson: String): String
    external fun activeInputGeneration(session: Int): Long
    external fun effectiveAvatarVisionDir(): String?
    external fun bundledAvatarVisionDir(): String?
    external fun revokeRemoteAgentSessions(instanceId: String, sessionId: String): String
    external fun notifyTrimMemory(level: Int): Boolean
    external fun notifyProactiveBattleMemoryTrim(): Boolean
    external fun notifyWebViewLifecycle(attached: Boolean, reclaimIntentional: Boolean)
    @JvmStatic external fun purgeNativeHeap(): Boolean
    @JvmStatic external fun nativeHeapAllocatorStatsJson(): String?

    internal fun loadBattleLauncherOptionsSafe(presetId: String): String? =
        try {
            loadBattleLauncherOptionsJson(presetId)
        } catch (_: UnsatisfiedLinkError) {
            null
        } catch (error: Throwable) {
            android.util.Log.w("FGAA", "loadBattleLauncherOptionsJson failed for presetId=$presetId", error)
            null
        }

    internal fun saveBattleLauncherOptionsSafe(presetId: String, optionsJson: String): Boolean =
        try {
            saveBattleLauncherOptionsJson(presetId, optionsJson)
        } catch (_: UnsatisfiedLinkError) {
            false
        } catch (error: Throwable) {
            android.util.Log.w("FGAA", "saveBattleLauncherOptionsJson failed for presetId=$presetId", error)
            false
        }

    internal fun applyBattleLauncherConsumptionSafe(presetId: String, deltaJson: String): String? =
        try {
            applyBattleLauncherConsumptionJson(presetId, deltaJson)
        } catch (_: UnsatisfiedLinkError) {
            null
        } catch (error: Throwable) {
            android.util.Log.w("FGAA", "applyBattleLauncherConsumptionJson failed for presetId=$presetId", error)
            null
        }
    private val detectionResults = OverlayDetectionResults()
    fun detectionResult(taskId: Long): String? = detectionResults.get(taskId)

    private fun controlResultJson(result: ControlCommandResult): String = buildJsonObject {
        put("accepted", result.accepted)
        put("status", result.status)
        result.reason?.let { put("reason", it) }
        result.appliedRevision?.let { put("appliedRevision", it) }
    }.toString()

    private fun controlErrorJson(reason: String): String =
        controlResultJson(ControlCommandResult(accepted = false, status = "rejected", reason = reason))

    /**
     * Direct JNI pause/resume control bypassing `MainActivity` / `AndroidRuntimePlugin` (T19/T20).
     * Accepts `{ instanceId, nativeTaskId, paused, commandId?, runId?, controlEpoch? }`.
     */
    @Suppress("unused")
    fun setFgaPausedDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val paused = (json["paused"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
            ?: return controlErrorJson("missing_paused")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.handleControlCommand(
                AgentControlFrame.SetPaused(
                    nativeTaskId = nativeTaskId,
                    paused = paused,
                    commandId = commandId,
                    runId = runId,
                    controlEpoch = controlEpoch,
                ),
            )
            if (result.accepted) {
                RunControlsCoordinator.refresh()
            }
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI stop-after-run control bypassing `MainActivity` / `AndroidRuntimePlugin` (T19/T20).
     * Accepts `{ instanceId, nativeTaskId, enabled | stopAfterRun, commandId?, runId?, controlEpoch? }`.
     */
    @Suppress("unused")
    fun setFgaStopAfterRunDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val enabled = ((json["enabled"] ?: json["stopAfterRun"]) as? JsonPrimitive)
            ?.takeIf { !it.isString }?.booleanOrNull
            ?: return controlErrorJson("missing_enabled")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.handleControlCommand(
                AgentControlFrame.SetStopAfterRun(
                    nativeTaskId = nativeTaskId,
                    enabled = enabled,
                    commandId = commandId,
                    runId = runId,
                    controlEpoch = controlEpoch,
                ),
            )
            if (result.accepted) {
                liveStatusStore.markStopAfterRunRequested(current.taskId, current.runEpoch, enabled)
                RunControlsCoordinator.refresh()
            }
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI between-run battle patch staging bypassing `MainActivity` / `AndroidRuntimePlugin` (T19/T20).
     * Accepts `{ instanceId, nativeTaskId, commandId, runId, controlEpoch, patchId, sha256 }`.
     */
    @Suppress("unused")
    fun stageBattlePatchDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: return controlErrorJson("missing_command_id")
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_run_id")
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            ?: return controlErrorJson("missing_control_epoch")
        val patchId = (json["patchId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_patch_id")
        val sha256 = (json["sha256"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_sha256")

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.stageBattlePatch(
                nativeTaskId = nativeTaskId,
                commandId = commandId,
                runId = runId,
                controlEpoch = controlEpoch,
                patchId = patchId,
                sha256 = sha256,
            )
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI staged battle patch cancellation bypassing `MainActivity` / `AndroidRuntimePlugin`.
     * Accepts `{ instanceId, nativeTaskId, commandId, runId, controlEpoch, patchId? }`.
     */
    @Suppress("unused")
    fun cancelStagedPatchDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: return controlErrorJson("missing_command_id")
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_run_id")
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            ?: return controlErrorJson("missing_control_epoch")
        val patchId = json["patchId"]?.takeIf { it != JsonNull }?.let { elem ->
            (elem as? JsonPrimitive)?.takeIf { it.isString }?.content
        }

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.cancelStagedPatch(
                nativeTaskId = nativeTaskId,
                commandId = commandId,
                runId = runId,
                controlEpoch = controlEpoch,
                patchId = patchId,
            )
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI `sceneEpoch`-bound enum recovery action bypassing `MainActivity` / `AndroidRuntimePlugin` (P4-7d / T33).
     * Accepts `{ instanceId, nativeTaskId, commandId, runId, controlEpoch, expectedSceneEpoch, action, buttonIndex? }`.
     */
    @Suppress("unused")
    fun dispatchRecoveryActionDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: return controlErrorJson("missing_command_id")
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_run_id")
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            ?: return controlErrorJson("missing_control_epoch")
        val expectedSceneEpoch = (json["expectedSceneEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            ?: return controlErrorJson("missing_expected_scene_epoch")
        val action = (json["action"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_action")
        val buttonIndex = json["buttonIndex"]?.takeIf { it != JsonNull }?.let { elem ->
            (elem as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
                ?: return controlErrorJson("invalid_button_index")
        }

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.handleControlCommand(
                AgentControlFrame.RecoveryAction(
                    nativeTaskId = nativeTaskId,
                    commandId = commandId,
                    runId = runId,
                    controlEpoch = controlEpoch,
                    expectedSceneEpoch = expectedSceneEpoch,
                    action = action,
                    buttonIndex = buttonIndex,
                ),
            )
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI live batch quota adjustment bypassing `MainActivity` / `AndroidRuntimePlugin` (API-05).
     * Accepts `{ instanceId, nativeTaskId, commandId, runId, controlEpoch, limitRuns?, refillCount? }`.
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_method`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun adjustBatchQuotaDirectJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val nativeTaskId = (json["nativeTaskId"] as? JsonPrimitive)?.longOrNull
            ?: return controlErrorJson("missing_native_task_id")
        val commandId = (json["commandId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            ?: return controlErrorJson("missing_command_id")
        val runId = (json["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: return controlErrorJson("missing_run_id")
        val controlEpoch = (json["controlEpoch"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            ?: return controlErrorJson("missing_control_epoch")
        val limitRuns = json["limitRuns"]?.takeIf { it != JsonNull }?.let { elem ->
            (elem as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
                ?: return controlErrorJson("invalid_limit_runs")
        }
        val refillCount = json["refillCount"]?.takeIf { it != JsonNull }?.let { elem ->
            (elem as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
                ?: return controlErrorJson("invalid_refill_count")
        }
        if (limitRuns == null && refillCount == null) {
            return controlErrorJson("missing_quota_fields")
        }

        val current = activeControl
        if (current == null || (instanceId.isNotEmpty() && current.instanceId != instanceId)) {
            controlErrorJson("task_not_active")
        } else {
            val result = current.action.handleControlCommand(
                AgentControlFrame.AdjustBatchQuota(
                    nativeTaskId = nativeTaskId,
                    commandId = commandId,
                    runId = runId,
                    controlEpoch = controlEpoch,
                    limitRuns = limitRuns,
                    refillCount = refillCount,
                ),
            )
            controlResultJson(result)
        }
    } catch (error: Exception) {
        controlErrorJson(error.message ?: error.javaClass.simpleName)
    }

    /**
     * Direct JNI on-demand fresh frame & metadata acquisition (API-01).
     * Forces active capture producer (`VirtualNativeCapture` / `LocalShizukuCapture` / `LocalCaptureService`)
     * to acquire any pending compositor frame and returns `{ ok, frameSequence, capturedAtMs, ageMs, displayId, captureBackend, changed }`.
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_query`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun acquireFreshFrameDirectJson(): String = try {
        val owner = runCatching { CaptureOwnerTracker.activeOwnerRecord() }.getOrDefault(CaptureOwnerRecord())
        val meta = when {
            runCatching { VirtualNativeCapture.active() }.getOrDefault(false) ||
                owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU ->
                VirtualNativeCapture.acquireFreshFrameMetadata()
            runCatching { LocalShizukuCapture.active() }.getOrDefault(false) ||
                owner.backend == CaptureBackendKind.LOCAL_SHIZUKU ->
                LocalShizukuCapture.acquireFreshFrameMetadata()
            runCatching { LocalCaptureService.instance != null }.getOrDefault(false) ||
                owner.backend == CaptureBackendKind.LOCAL_ACCESSIBILITY ->
                LocalCaptureService.acquireFreshFrameMetadata()
            else -> FreshFrameMetadata(ok = false, error = "no_active_capture")
        }
        meta.toJsonString()
    } catch (error: Throwable) {
        FreshFrameMetadata(
            ok = false,
            error = error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName,
        ).toJsonString()
    }

    /**
     * Direct JNI on-demand runtime diagnostics (`<3ms`, zero background threads, API-02).
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_query`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun runtimeDiagnosticsDirectJson(): String = try {
        AndroidRuntimeDiagnostics.collectLiveJson()
    } catch (error: Throwable) {
        RuntimeDiagnosticsSnapshot(
            observedAt = AndroidRuntimeDiagnostics.formatUtcRfc3339(System.currentTimeMillis()),
            processUptimeSecs = 0L,
            capture = RuntimeCaptureSnapshot(),
            memoryMiB = RuntimeMemorySnapshot(),
            cpu = RuntimeCpuSnapshot(),
            recentLogTail = FgaaLogRingBuffer.tail(FgaaLogRingBuffer.MAX_LINES),
        ).toJsonString()
    }

    /**
     * Direct JNI in-app virtual-display screensaver toggle (API-06).
     * Accepts `{"enabled": true|false}`.
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_method`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun setScreensaverDirectJson(payload: String): String = try {
        val root = Json.parseToJsonElement(payload) as? JsonObject
            ?: return ScreensaverDirectResult(
                ok = false,
                enabled = false,
                screensaverActive = runCatching { ScreensaverRuntime.controller.isActive() }.getOrDefault(false),
                canActivate = false,
                code = ScreensaverRuntime.CODE_INVALID_PAYLOAD,
                message = "Screensaver payload must be a JSON object",
            ).toJsonString()
        val enabled = (root["enabled"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
            ?: return ScreensaverDirectResult(
                ok = false,
                enabled = false,
                screensaverActive = runCatching { ScreensaverRuntime.controller.isActive() }.getOrDefault(false),
                canActivate = false,
                code = ScreensaverRuntime.CODE_INVALID_PAYLOAD,
                message = "Field 'enabled' must be a boolean",
            ).toJsonString()
        val result = ScreensaverRuntime.setEnabledDirect(enabled) { block -> runOnMainSyncDirect(block = block) }
        FgaaLog.i("Screensaver direct enabled=$enabled ok=${result.ok} active=${result.screensaverActive} code=${result.code ?: "OK"}")
        result.toJsonString()
    } catch (error: Throwable) {
        ScreensaverDirectResult(
            ok = false,
            enabled = false,
            screensaverActive = runCatching { ScreensaverRuntime.controller.isActive() }.getOrDefault(false),
            canActivate = false,
            code = ScreensaverRuntime.CODE_INVALID_PAYLOAD,
            message = error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName,
        ).toJsonString()
    }

    /**
     * Direct JNI guarded fallback manual input (`tap` / `swipe` / `back`) bypassing `MainActivity`.
     * Enforces all real safety gates (owner isolation, strict virtual-display no-fallback,
     * unlocked + interactive + FGO foreground checks on display 0) with zero count budget limits.
     */
    @Suppress("unused")
    fun dispatchFallbackInputDirectJson(payload: String): String = try {
        val adapter = AndroidFallbackInputBackendAdapter(
            contextProvider = { if (::applicationContext.isInitialized) applicationContext else null },
            generationProvider = { session -> activeInputGeneration(session) },
        )
        FallbackManualInputDispatcher.dispatchJson(payload, adapter)
    } catch (error: Exception) {
        FallbackInputResponse(
            ok = false,
            accepted = false,
            code = FallbackManualInputDispatcher.CODE_DISPATCH_FAILED,
            message = error.message ?: error.javaClass.simpleName,
        ).toJsonString()
    }

    /**
     * Direct JNI External Agent FGO auto-launch (`mode: "auto" | "virtual" | "overlay" | "floating"`).
     * Bypasses `MainActivity` / WebView so headless agent sessions can bring up either a background
     * virtual display or display-0 floating overlay + FGO reliably.
     */
    @Suppress("unused")
    fun launchGameDirectJson(payload: String): String = synchronized(launchGameLock) {
        try {
            val adapter = AndroidLaunchGameAdapter(
                contextProvider = { if (::applicationContext.isInitialized) applicationContext else null },
            )
            AgentLaunchGameOrchestrator.launchJson(payload, adapter)
        } catch (error: Exception) {
            AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED,
                message = error.message ?: error.javaClass.simpleName,
                requestedMode = AgentLaunchGameOrchestrator.MODE_AUTO,
            ).toJsonString()
        }
    }

    private fun runOnMainSyncDirect(timeoutMs: Long = 5_000L, block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
            return
        }
        val latch = CountDownLatch(1)
        var failure: Throwable? = null
        Handler(Looper.getMainLooper()).post {
            try {
                block()
            } catch (error: Throwable) {
                failure = error
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            error("Timed out waiting for Android main thread")
        }
        failure?.let {
            if (it is RuntimeException) throw it
            throw IllegalStateException(it.message ?: it.javaClass.simpleName, it)
        }
    }

    private fun waitForConditionBounded(timeoutMs: Long = 3_000L, stepMs: Long = 50L, predicate: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (!predicate()) {
            if (SystemClock.elapsedRealtime() >= deadline) break
            runCatching { Thread.sleep(stepMs) }
        }
    }

    /**
     * Direct JNI live Android device & capture health probe for RC-11 (`deviceHealth` snapshot).
     * Wraps every probe in `runCatching` so missing context or permissions return honest `null`
     * fields and never throw.
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_query`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun deviceHealthDirectJson(): String = try {
        val ctx = if (::applicationContext.isInitialized) applicationContext else null

        val screenOn: Boolean? = ctx?.let { context ->
            runCatching {
                (context.getSystemService(Context.POWER_SERVICE) as? PowerManager)?.isInteractive
            }.getOrNull()
        }

        val keyguardLocked: Boolean? = ctx?.let { context ->
            runCatching {
                (context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked
            }.getOrNull()
        }

        var batteryPercent: Int? = null
        var isCharging: Boolean? = null
        var temperatureC: Double? = null
        if (ctx != null) {
            runCatching {
                val batteryIntent = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                if (batteryIntent != null) {
                    val level = batteryIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                    val scale = batteryIntent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                    if (level >= 0 && scale > 0) {
                        batteryPercent = ((level * 100) / scale).coerceIn(0, 100)
                    }
                    val status = batteryIntent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                    val plugged = batteryIntent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
                    if (status != -1 || plugged > 0) {
                        isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                            status == BatteryManager.BATTERY_STATUS_FULL ||
                            plugged != 0
                    }
                    val tempTenths = batteryIntent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
                    if (tempTenths != Int.MIN_VALUE && tempTenths in -1000..2000) {
                        temperatureC = tempTenths / 10.0
                    }
                }
            }
        }

        val ownerBackend = runCatching { CaptureOwnerTracker.currentBackend() }.getOrDefault(CaptureBackendKind.NONE)
        val virtualActive = runCatching { VirtualNativeCapture.active() }.getOrDefault(false)
        val virtualSessionActive = runCatching { VirtualDisplaySession.isActive() }.getOrDefault(false)
        val localShizukuActive = runCatching { LocalShizukuCapture.active() }.getOrDefault(false)
        val localA11yActive = runCatching { LocalCaptureService.instance != null }.getOrDefault(false)

        var transportKind: String? = null
        var displayId: Int? = null
        var gameProcessAlive: Boolean? = null
        var captureHealthState: String? = "disconnected"
        var virtualInputFaulted = false

        when {
            virtualActive || virtualSessionActive || ownerBackend == CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                transportKind = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU
                val cap = runCatching { VirtualNativeCapture.status() }.getOrNull()
                val sessionJson = if (virtualSessionActive && Looper.myLooper() != Looper.getMainLooper()) {
                    runCatching { VirtualDisplaySession.status() }.getOrNull()
                } else {
                    null
                }
                val displayJson = sessionJson?.optJSONObject("display")
                displayId = cap?.optInt("display_id", -1)?.takeIf { it > 0 }
                    ?: displayJson?.optInt("displayId", -1)?.takeIf { it > 0 }

                val gamePkg = displayJson?.optString("gamePackage", "").orEmpty()
                    .ifBlank { runCatching { VirtualNativeCapture.currentGamePackage() }.getOrDefault("") }
                val gameTaskState = displayJson?.optString("gameTaskState", "").orEmpty()
                    .ifBlank { cap?.optString("gameTaskState", "").orEmpty() }
                gameProcessAlive = if (gamePkg.isNotBlank()) {
                    AgentLaunchGameOrchestrator.isVirtualGameTaskAlive(gamePkg, gameTaskState)
                } else {
                    false
                }

                val rawHealth = displayJson?.optString("healthState", "").orEmpty()
                    .ifBlank { cap?.optString("healthState", "").orEmpty() }
                    .ifBlank { sessionJson?.optString("healthState", "").orEmpty() }
                captureHealthState = normalizeCaptureHealthState(rawHealth) ?: "disconnected"

                val combinedError = buildString {
                    cap?.optString("error", "")?.takeIf { it.isNotBlank() }?.let { append(it).append(' ') }
                    sessionJson?.optString("error", "")?.takeIf { it.isNotBlank() }?.let { append(it).append(' ') }
                    displayJson?.optString("error", "")?.takeIf { it.isNotBlank() }?.let { append(it) }
                }
                virtualInputFaulted = (cap?.optBoolean("inputFaulted", false) == true) ||
                    (displayJson?.optBoolean("inputFaulted", false) == true) ||
                    (sessionJson?.optBoolean("inputFaulted", false) == true) ||
                    combinedError.contains("uncertain", ignoreCase = true)
            }
            localShizukuActive || ownerBackend == CaptureBackendKind.LOCAL_SHIZUKU -> {
                transportKind = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU
                displayId = 0
                val fgPkg = runCatching {
                    val live = if (LocalShizukuSession.isConnected() && Looper.myLooper() != Looper.getMainLooper()) {
                        LocalShizukuSession.status().optString("foregroundPkg", "")
                    } else {
                        ""
                    }
                    live.ifBlank { LocalShizukuCapture.currentForegroundPackage() }
                }.getOrDefault("")
                if (fgPkg.isNotBlank()) {
                    gameProcessAlive = GameServers.packageNames.containsKey(fgPkg)
                }
                captureHealthState = normalizeCaptureHealthState(
                    runCatching { LocalShizukuCapture.currentHealthReport().state.name }.getOrNull(),
                ) ?: "disconnected"
            }
            localA11yActive || ownerBackend == CaptureBackendKind.LOCAL_ACCESSIBILITY -> {
                transportKind = AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY
                displayId = 0
                val fgPkg = runCatching { RunControlsCoordinator.currentForegroundPackage() }.getOrDefault("")
                if (fgPkg.isNotBlank()) {
                    gameProcessAlive = GameServers.packageNames.containsKey(fgPkg)
                }
                captureHealthState = normalizeCaptureHealthState(
                    runCatching { LocalCaptureService.status().optString("healthState", "") }.getOrNull(),
                ) ?: "disconnected"
            }
        }

        AndroidDeviceHealthSnapshot(
            ok = true,
            screenOn = screenOn,
            keyguardLocked = keyguardLocked,
            batteryPercent = batteryPercent,
            isCharging = isCharging,
            temperatureC = temperatureC,
            transportKind = transportKind,
            displayId = displayId,
            gameProcessAlive = gameProcessAlive,
            captureHealthState = captureHealthState,
            virtualInputFaulted = virtualInputFaulted,
            blackFrameDetected = CaptureBlackFrameMonitor.blackFrameDetected(),
            consecutiveBlackFrames = CaptureBlackFrameMonitor.consecutiveBlackFrames(),
            screensaverActive = runCatching { ScreensaverRuntime.controller.isActive() }.getOrDefault(false),
        ).toJsonString()
    } catch (_: Throwable) {
        AndroidDeviceHealthSnapshot(
            ok = true,
            blackFrameDetected = runCatching { CaptureBlackFrameMonitor.blackFrameDetected() }.getOrDefault(false),
            consecutiveBlackFrames = runCatching { CaptureBlackFrameMonitor.consecutiveBlackFrames() }.getOrDefault(0),
            screensaverActive = runCatching { ScreensaverRuntime.controller.isActive() }.getOrDefault(false),
        ).toJsonString()
    }

    /**
     * Direct JNI display/capture teardown for RC-11 (`POST /agent/api/v1/release-display`).
     * Cleanly stops active virtual/local capture sessions, disconnects `VirtualDisplaySession`,
     * and resets the black-frame counter.
     * Note: kept as an instance method on `object NativeFgaBridge` (no `@JvmStatic`) to match
     * `fgaa_android_host::call_bridge_json_query`'s `JNIEnv::call_method` on `NativeFgaBridge.INSTANCE`.
     */
    @Suppress("unused")
    fun releaseDisplayDirectJson(): String = synchronized(launchGameLock) {
        var previousDisplayId: Int? = null
        try {
            previousDisplayId = runCatching {
                VirtualNativeCapture.status().optInt("display_id", -1).takeIf { it > 0 }
            }.getOrNull()
                ?: runCatching {
                    if (VirtualDisplaySession.isActive() && Looper.myLooper() != Looper.getMainLooper()) {
                        VirtualDisplaySession.status().optJSONObject("display")?.optInt("displayId", -1)?.takeIf { it > 0 }
                    } else {
                        null
                    }
                }.getOrNull()
                ?: if (runCatching { LocalShizukuCapture.active() || LocalCaptureService.instance != null }.getOrDefault(false)) {
                    0
                } else {
                    null
                }

            if (running.get()) {
                return@synchronized AndroidReleaseDisplayResult(
                    ok = false,
                    released = false,
                    previousDisplayId = previousDisplayId,
                    message = "An automation task is currently running; stop it before releasing the display",
                ).toJsonString()
            }

            val hadVirtual = runCatching {
                VirtualNativeCapture.active() || VirtualNativeCapture.isDraining() || VirtualDisplaySession.isActive()
            }.getOrDefault(false)
            val hadLocalShizuku = runCatching {
                LocalShizukuCapture.active() || LocalShizukuCapture.isDraining()
            }.getOrDefault(false)
            val hadLocalA11y = runCatching {
                LocalCaptureService.instance != null || LocalCaptureService.requested
            }.getOrDefault(false)

            if (hadVirtual) {
                runCatching { VirtualNativeCapture.stop() }
                runCatching { runOnMainSyncDirect { VirtualDisplaySession.disconnect() } }
                waitForConditionBounded {
                    !VirtualNativeCapture.active() && !VirtualNativeCapture.isDraining() && !VirtualDisplaySession.isActive()
                }
            }
            if (hadLocalShizuku) {
                runCatching { LocalShizukuCapture.stop() }
                waitForConditionBounded {
                    !LocalShizukuCapture.active() && !LocalShizukuCapture.isDraining()
                }
            }
            if (hadLocalA11y) {
                runCatching { runOnMainSyncDirect { LocalCaptureService.cancel() } }
                waitForConditionBounded {
                    LocalCaptureService.instance == null && !LocalCaptureService.requested
                }
            }

            CaptureBlackFrameMonitor.reset()

            val released = hadVirtual || hadLocalShizuku || hadLocalA11y
            val message = when {
                hadVirtual && (hadLocalShizuku || hadLocalA11y) -> "Virtual display and local capture released"
                hadVirtual -> "Virtual display released"
                hadLocalShizuku || hadLocalA11y -> "Local capture display released"
                else -> "No active display session to release"
            }
            AndroidReleaseDisplayResult(
                ok = true,
                released = released,
                previousDisplayId = previousDisplayId,
                message = message,
            ).toJsonString()
        } catch (error: Exception) {
            CaptureBlackFrameMonitor.reset()
            AndroidReleaseDisplayResult(
                ok = false,
                released = false,
                previousDisplayId = previousDisplayId,
                message = error.message ?: error.javaClass.simpleName,
            ).toJsonString()
        }
    }

    /** Direct JNI Layer-4 battle configuration validation using `host-android-core.jar` types. */
    @Suppress("unused")
    fun validateBattleConfigDirectJson(payload: String): String =
        runHostValidatorOperation("validateBattleConfig", payload)

    /** Direct JNI Layer-4 run snapshot validation using `host-android-core.jar` types. */
    @Suppress("unused")
    fun validateRunDirectJson(payload: String): String =
        runHostValidatorOperation("validateRun", payload)

    /** Direct JNI Layer-4 battle patch validation using `BattlePatchValidator` in `host-android-core.jar`. */
    @Suppress("unused")
    fun validateBattlePatchDirectJson(payload: String): String =
        runHostValidatorOperation("validateBattlePatch", payload)

    /** Direct JNI Phase 4 P4-6c Navigation Pack & Authoring RPCs via `NavigationRpcHandler` in `host-android-core.jar`. */
    @Suppress("unused")
    fun validateNavPacksDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("validateNavPacks", payload)

    @Suppress("unused")
    fun buildNavCatalogDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("buildNavCatalog", payload)

    @Suppress("unused")
    fun navAuthoringSeedDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("navAuthoringSeed", payload)

    @Suppress("unused")
    fun navAuthoringCalibrateDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("navAuthoringCalibrate", payload)

    @Suppress("unused")
    fun navAuthoringReplayDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("navAuthoringReplay", payload)

    @Suppress("unused")
    fun navAuthoringExportDirectJson(payload: String): String =
        NavigationRpcHandler.handleDirectJson("navAuthoringExport", payload)

    /**
     * Validates directly against `BattlePreferences`, `RunPreferences`, `QuestNavigationTarget`,
     * and `BattlePatchValidator` (all packaged in `host-android-core.jar`, unlike desktop `MainKt`).
     */
    private fun runHostValidatorOperation(operation: String, payload: String): String {
        var reqId: kotlinx.serialization.json.JsonElement = JsonPrimitive("android-direct-$operation")
        return try {
            val raw = Json.parseToJsonElement(payload).jsonObject
            raw["id"]?.let { reqId = it }
            val result: JsonObject = when (operation) {
                "validateBattleConfig" -> {
                    val configuration = (raw["configuration"] as? JsonObject) ?: raw
                    require(configuration.toString().length <= 1048576) { "Battle configuration too large" }
                    val preferences = BattlePreferences("validation", configuration)
                    preferences.validate()
                    AutoSkillCommand.parse(preferences.skillCommand)
                    buildJsonObject {
                        put("valid", true)
                        put("server", preferences.server?.serialize()?.let(::JsonPrimitive) ?: JsonNull)
                        put("party", preferences.party)
                        putJsonArray("materials") { preferences.materials.forEach { add(JsonPrimitive(it.name)) } }
                        preferences.partyEditorConfig?.let { pe ->
                            put("partyEditorVersion", pe.version)
                            put("hasExtendedSupport", pe.hasExtendedSupport)
                            put("hasConditionalBattle", pe.hasConditionalBattle)
                        }
                    }
                }
                "validateBattlePatch" -> {
                    val baseConfig = raw["baseConfiguration"]?.let {
                        it as? JsonObject ?: error("Invalid baseConfiguration")
                    } ?: JsonObject(emptyMap())
                    val patch = raw["patch"] as? JsonObject ?: error("Missing patch")
                    require(baseConfig.toString().length + patch.toString().length <= 1048576) {
                        "Battle patch payload too large"
                    }
                    val externalManaged = raw["externalManaged"]?.let { elem ->
                        require(elem is JsonPrimitive && !elem.isString && elem.booleanOrNull != null) {
                            "externalManaged must be boolean"
                        }
                        elem.boolean
                    } ?: true
                    val allowPreverifiedPlan = raw["allowPreverifiedPlan"]?.let { elem ->
                        require(elem is JsonPrimitive && !elem.isString && elem.booleanOrNull != null) {
                            "allowPreverifiedPlan must be boolean"
                        }
                        elem.boolean
                    } ?: false
                    val serverHint = raw["server"]?.let { elem ->
                        if (elem == JsonNull) null
                        else (elem as? JsonPrimitive)?.takeIf { it.isString }?.content
                            ?: error("server must be string")
                    }
                    val budgetObj = raw["budget"]?.let { elem ->
                        if (elem == JsonNull) null
                        else elem as? JsonObject ?: error("budget must be object")
                    }
                    val budgetMaxRefills = budgetObj?.get("maxRefills")?.let { elem ->
                        require(elem is JsonPrimitive && !elem.isString && elem.intOrNull != null) {
                            "budget.maxRefills must be integer"
                        }
                        elem.int
                    }
                    val budgetAllowedResources = budgetObj?.get("allowedResources")?.let { elem ->
                        require(elem is JsonArray) { "budget.allowedResources must be array" }
                        elem.map { item ->
                            val str = (item as? JsonPrimitive)?.takeIf { it.isString }?.content
                                ?: error("Invalid resource in budget")
                            enumValueOf<RefillResourceEnum>(str)
                        }.toSet()
                    }
                    BattlePatchValidator.validatePatch(
                        baseConfiguration = baseConfig,
                        patch = patch,
                        externalManaged = externalManaged,
                        budgetMaxRefills = budgetMaxRefills,
                        budgetAllowedResources = budgetAllowedResources,
                        allowPreverifiedPlan = allowPreverifiedPlan,
                        serverHint = serverHint,
                    ).toJson()
                }
                "validateRun" -> {
                    val snapshot = (raw["snapshot"] as? JsonObject) ?: raw
                    if ((snapshot["mode"] as? JsonPrimitive)?.contentOrNull == "Navigate") {
                        NavigationRpcHandler.validateNavigateRun(snapshot)
                    } else {
                        val prefs = RunPreferences(snapshot)
                        val partyEditor = (prefs.selectedBattleConfig as? BattlePreferences)?.partyEditorConfig
                        buildJsonObject {
                            put("valid", true)
                            put("taskId", prefs.taskId)
                            put("mode", prefs.scriptMode.name)
                            put("server", prefs.gameServer.serialize())
                            put("battleConfigId", prefs.selectedBattleConfig.id)
                            put("refillCount", prefs.selectedServerConfigPref.currentAppleCount)
                            putJsonArray("refillResources") {
                                prefs.selectedServerConfigPref.resources.forEach { add(JsonPrimitive(it.name)) }
                            }
                            put("limitRuns", prefs.selectedServerConfigPref.limitRuns)
                            put("shouldLimitRuns", prefs.selectedServerConfigPref.shouldLimitRuns)
                            put("waitMultiplier", prefs.platformPrefs.waitMultiplier)
                            put("skillDelayMs", prefs.skillDelay.inWholeMilliseconds)
                            put("gameExecution", false)
                            if (partyEditor != null) {
                                put("partyEditorVersion", partyEditor.version)
                                put("hasExtendedSupport", partyEditor.hasExtendedSupport)
                                put("hasConditionalBattle", partyEditor.hasConditionalBattle)
                            }
                        }
                    }
                }
                else -> error("Unsupported validation operation: $operation")
            }
            buildJsonObject {
                put("protocol", 1)
                put("id", reqId)
                put("ok", true)
                put("result", result)
            }.toString()
        } catch (error: Exception) {
            buildJsonObject {
                put("protocol", 1)
                put("id", reqId)
                put("ok", false)
                put("error", error.message ?: error.javaClass.simpleName)
            }.toString()
        }
    }

    /** Direct JNI Android NsdManager + bounded MulticastLock LAN discovery window start. */
    @Suppress("unused")
    fun startLanDiscoveryWindowDirectJson(payload: String): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        val json = if (payload.isBlank()) JsonObject(emptyMap()) else Json.parseToJsonElement(payload).jsonObject
        val durationMs = (json["durationMs"] as? JsonPrimitive)?.longOrNull ?: LanDiscoveryHelper.DEFAULT_WINDOW_MS
        val browsePeers = (json["browsePeers"] as? JsonPrimitive)?.booleanOrNull ?: true
        val advertise = (json["advertise"] as? JsonPrimitive)?.booleanOrNull ?: true
        val beacon = if (advertise) {
            val deviceId = (json["deviceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim().orEmpty()
            val deviceName = (json["deviceName"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim().orEmpty()
            val port = (json["port"] as? JsonPrimitive)?.intOrNull ?: 12702
            val acceptingPairRequests = (json["acceptingPairRequests"] as? JsonPrimitive)?.booleanOrNull ?: false
            if (deviceId.isNotEmpty()) {
                LanDiscoveryHelper.BeaconMetadata(
                    deviceId = deviceId,
                    deviceName = deviceName,
                    port = port,
                    acceptingPairRequests = acceptingPairRequests,
                )
            } else null
        } else null
        LanDiscoveryHelper.startWindow(
            context = applicationContext,
            beacon = beacon,
            browsePeers = browsePeers,
            durationMs = durationMs,
        ).toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("ok", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /** Direct JNI stop for Android NsdManager & MulticastLock window. */
    @Suppress("unused")
    fun stopLanDiscoveryWindowDirectJson(): String = try {
        LanDiscoveryHelper.stopWindow().toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("ok", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /** Direct JNI status query for Android NsdManager discovery window and discovered peers. */
    @Suppress("unused")
    fun lanDiscoveryStatusDirectJson(): String = try {
        LanDiscoveryHelper.statusJson().toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("ok", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /**
     * Direct JNI query for the current active network fingerprint (zero extra permissions; uses
     * existing `ACCESS_NETWORK_STATE` / `ConnectivityManager` + `LinkProperties` only).
     * Used by Rust to bind authorized LAN client IPs to the current Wi-Fi/network.
     */
    @Suppress("unused")
    fun currentNetworkFingerprintJson(): String = try {
        if (!::applicationContext.isInitialized) {
            AndroidNetworkFingerprint.noActiveNetwork().toJsonString()
        } else {
            val cm = applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val network = cm?.activeNetwork
            val caps = if (network != null) cm.getNetworkCapabilities(network) else null
            val linkProps = if (network != null) cm.getLinkProperties(network) else null
            if (network == null || caps == null || linkProps == null) {
                AndroidNetworkFingerprint.noActiveNetwork().toJsonString()
            } else {
                val transport = when {
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                    else -> "other"
                }
                val subnets = linkProps.linkAddresses.mapNotNull { linkAddr ->
                    val inet4 = linkAddr.address as? Inet4Address ?: return@mapNotNull null
                    AndroidNetworkFingerprint.ipv4SubnetPrefix(inet4.address, linkAddr.prefixLength)
                }
                val gateways = linkProps.routes.mapNotNull { route ->
                    if (!route.isDefaultRoute) return@mapNotNull null
                    val gw = route.gateway as? Inet4Address ?: return@mapNotNull null
                    gw.hostAddress
                }
                val dnsServers = linkProps.dnsServers.mapNotNull { dns ->
                    (dns as? Inet4Address)?.hostAddress
                }
                val wifiInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    runCatching { caps.transportInfo as? WifiInfo }.getOrNull()
                } else {
                    null
                }
                val rawSsid = runCatching { wifiInfo?.ssid }.getOrNull()
                val rawBssid = runCatching { wifiInfo?.bssid }.getOrNull()
                AndroidNetworkFingerprint.buildNetworkFingerprint(
                    transport = transport,
                    interfaceName = linkProps.interfaceName,
                    ipv4Subnets = subnets,
                    ipv4Gateways = gateways,
                    ipv4DnsServers = dnsServers,
                    rawWifiSsid = rawSsid,
                    rawWifiBssid = rawBssid,
                ).toJsonString()
            }
        }
    } catch (_: SecurityException) {
        AndroidNetworkFingerprint.noActiveNetwork().toJsonString()
    } catch (_: Exception) {
        AndroidNetworkFingerprint.noActiveNetwork().toJsonString()
    }

    /** Direct JNI update for the floating run-controls PC-connected indicator badge (T28). */
    @Suppress("unused")
    fun updateRemoteSessionBadgeJson(payload: String): String = try {
        val json = Json.parseToJsonElement(payload).jsonObject
        val active = (json["active"] as? JsonPrimitive)?.booleanOrNull ?: false
        if (!active) {
            RunControlsCoordinator.updateRemoteSessionBadge(null)
        } else {
            val role = (json["role"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim().orEmpty().ifEmpty { "observer" }
            val peerName = (json["peerName"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
            val sessionId = (json["sessionId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
            val instanceId = (json["instanceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
            RunControlsCoordinator.updateRemoteSessionBadge(
                RemoteSessionBadgeState(
                    role = role,
                    peerName = peerName,
                    sessionId = sessionId,
                    instanceId = instanceId,
                ),
            )
        }
        ""
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    /** One-tap local disconnect/revoke invoked from Android floating badge (T28). */
    fun revokeRemoteAgentSessionsFromOverlay(instanceId: String = "", sessionId: String = "") {
        RunControlsCoordinator.updateRemoteSessionBadge(null)
        val targetInstance = instanceId.ifBlank { activeInstance.orEmpty() }
        Thread {
            runCatching {
                val raw = revokeRemoteAgentSessions(targetInstance, sessionId)
                android.util.Log.i("FGAA", "Overlay remote session revoke completed: $raw")
            }.onFailure { error ->
                android.util.Log.w("FGAA", "Overlay remote session revoke failed", error)
            }
        }.start()
    }

    internal fun stopActiveTaskDirect() { activeInstance?.let(::requestStop) }
    fun stopActiveTask() { NativeTaskSupervisorRuntime.requestCancel("native_stop_active_task") }
    fun isRunning() = running.get()
    fun isExecutableTaskRunning(): Boolean = executableRunning.get()
    fun isRecentDetectionTaskId(taskId: Long): Boolean =
        taskId >= 0L && (taskId == activeDetectionTaskId || taskId == lastDetectionTaskId)

    /**
     * Direct JNI preview-cadence nudge from Rust (`screenshot_service` / `maa_core`) so
     * idle `实时截图 • LIVE` streams and manual refreshes wake on-demand capture across all
     * three Android capture backends without wasting CPU/battery when no preview is open.
     */
    @Suppress("unused")
    fun bumpLocalShizukuPreview(durationMs: Long) {
        LocalShizukuCapture.bumpPreviewWindow(durationMs)
        VirtualNativeCapture.bumpPreviewWindow(durationMs)
        LocalCaptureService.bumpPreviewWindow(durationMs)
    }

    /**
     * Lazy JNI pixel pull-up invoked by Rust (`GetLockedPixels` / `recordingFrame`) when
     * `FRAMES.current` is absent during metadata-only publishing (C3). Returns an independent
     * BGR byte array matching `(session, displayId, captureWidth, captureHeight)` or null.
     */
    @Suppress("unused")
    fun pullFramePixels(
        session: Int,
        displayId: Int,
        captureWidth: Int,
        captureHeight: Int,
    ): ByteArray? = try {
        val owner = CaptureOwnerTracker.activeOwnerRecord()
        if (!owner.isActive || owner.session != session || owner.displayId != displayId) {
            null
        } else {
            val bytes = when (owner.backend) {
                CaptureBackendKind.LOCAL_SHIZUKU ->
                    LocalShizukuCapture.pullPixelsForBridge(session, captureWidth, captureHeight)
                CaptureBackendKind.LOCAL_ACCESSIBILITY ->
                    LocalCaptureService.pullPixelsForBridge(session, captureWidth, captureHeight)
                CaptureBackendKind.VIRTUAL_SHIZUKU ->
                    VirtualNativeCapture.pullPixelsForBridge(session, displayId, captureWidth, captureHeight)
                CaptureBackendKind.NONE -> null
            }
            if (bytes != null) {
                CaptureBlackFrameMonitor.observeBgrFrame(bytes, captureWidth, captureHeight)
            }
            bytes
        }
    } catch (error: Throwable) {
        android.util.Log.w("FGAA", "pullFramePixels failed (session=$session, displayId=$displayId)", error)
        null
    }

    /**
     * Headless process-survival check invoked from Rust when `MainActivity` is destroyed.
     * Never depends on `MainActivity` or `WebView`.
     */
    @Suppress("unused")
    fun hasActiveBackgroundSession(): Boolean =
        running.get() ||
            BackgroundPiRecoveryManager.isRecoveryActive() ||
            NativeTaskSupervisorRuntime.supervisor.snapshot().isBusy ||
            VirtualDisplaySession.isActive() ||
            VirtualNativeCapture.active() ||
            LocalShizukuSession.isActive() ||
            LocalShizukuCapture.active() ||
            LocalCaptureService.instance != null

    /** Direct JNI capability probe for Rust `fgaa_ai_runtime_capabilities`. */
    @Suppress("unused")
    fun probeHeadlessPiCapabilitiesJson(): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        HeadlessPiSandbox.probeCapabilities(applicationContext).toJson().toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("ready", false)
            put("reason", "android_javascriptengine_probe_error:${error.javaClass.simpleName}")
            put("sandboxSupported", false)
            put("bundleAssetPresent", false)
            put("bundleBytes", 0L)
            put("piCoreVersion", "1.10.0")
        }.toString()
    }

    /** Direct JNI query for background Pi recovery status & persisted records (works without WebView). */
    @Suppress("unused")
    fun headlessPiRecoveryStatusJson(): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        BackgroundPiRecoveryManager.statusJson(applicationContext).toString()
    } catch (error: Exception) {
        buildJsonObject { put("error", error.message ?: error.javaClass.simpleName) }.toString()
    }

    /** Direct JNI trigger for on-demand background Pi recovery session. */
    @Suppress("unused")
    fun triggerHeadlessPiRecoveryJson(payload: String): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        val req = BackgroundPiRecoveryManager.parseTriggerRequest(payload)
        BackgroundPiRecoveryManager.triggerRecovery(applicationContext, req).toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("accepted", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /** Direct JNI cancel for active background Pi recovery session. */
    @Suppress("unused")
    fun cancelHeadlessPiRecoveryJson(reason: String): String = try {
        BackgroundPiRecoveryManager.cancelActiveRecovery(reason.ifBlank { "user_requested" }).toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("cancelled", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /**
     * Direct JNI isolated offscreen hidden WebView reader for Rust `fgaa_web_tools`.
     * Runs strictly offscreen against `applicationContext` with zero foreground UI interference.
     */
    @Suppress("unused")
    fun fetchIsolatedWebViewJson(payload: String): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        IsolatedWebViewReader.fetchJson(applicationContext, payload)
    } catch (error: Exception) {
        IsolatedWebViewReader.buildResultJson(
            ok = false,
            error = error.message ?: error.javaClass.simpleName,
        )
    }

    /**
     * Direct JNI controller-config resolution bypassing `MainActivity` / `wry::MAIN_PIPE` so
     * overlay launches after rotation and background sessions can resolve/rebind without WebView.
     * Returns `{ library_path, session, width, height, display_id, orientation, backend }`
     * or `{ "error": "..." }` in exclusive order:
     * `VirtualNativeCapture -> LocalShizukuCapture -> LocalCaptureService + LocalInputService`.
     */
    @Suppress("unused")
    fun nativeControllerConfigJson(): String = try {
        check(installed && ::nativeDirectory.isInitialized && ::applicationContext.isInitialized) {
            "FGA Android bridge is not initialized"
        }
        resolveNativeControllerConfig(applicationContext, nativeDirectory.absolutePath).toString()
    } catch (error: Exception) {
        org.json.JSONObject()
            .put("error", error.message ?: error.javaClass.simpleName)
            .toString()
    }

    internal fun resolveNativeControllerConfig(
        context: Context,
        nativeLibDir: String,
    ): org.json.JSONObject {
        val libPath = "$nativeLibDir/libmxu_lib.so"
        if (VirtualNativeCapture.active()) {
            val virtualStatus = VirtualNativeCapture.status()
            check(!virtualStatus.optBoolean("awaitingFreshFrame", false)) {
                "Waiting for a fresh virtual display frame before connecting"
            }
            return org.json.JSONObject(virtualStatus.toString())
                .put("library_path", libPath)
                .put("backend", CaptureBackendKind.VIRTUAL_SHIZUKU.name)
        }
        if (LocalShizukuCapture.active()) {
            if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
                LocalShizukuCapture.ensureCurrentGeometryFrame()
            }
            val localShizuku = LocalShizukuCapture.status(context)
            val session = localShizuku.getInt("session")
            val width = localShizuku.getInt("width")
            val height = localShizuku.getInt("height")
            val orientation = localShizuku.optInt("rotation", 0)
            val awaitingFreshFrame = localShizuku.optBoolean("awaitingFreshFrame", false)
            check(session >= 0 && width > 0 && height > 0 && !awaitingFreshFrame) {
                "Waiting for a fresh local Shizuku frame before connecting"
            }
            check(LocalShizukuCapture.isInputReady(session)) {
                localShizuku.optString("error").ifEmpty { "Local Shizuku session is not ready for input" }
            }
            return org.json.JSONObject()
                .put("library_path", libPath)
                .put("session", session)
                .put("width", width)
                .put("height", height)
                .put("display_id", 0)
                .put("orientation", orientation)
                .put("backend", CaptureBackendKind.LOCAL_SHIZUKU.name)
        }
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper() && LocalCaptureService.instance != null) {
            val expectedSize = LocalInputService.instance?.let { runCatching { it.dimensions() }.getOrNull() }
            LocalCaptureService.awaitSettledFrame(
                expectedWidth = expectedSize?.widthPixels ?: 0,
                expectedHeight = expectedSize?.heightPixels ?: 0,
                timeoutMs = 500L,
            )
        }
        fun resolveLocalAccessibility(): org.json.JSONObject {
            val service = LocalInputService.instance ?: error("Enable FGAA local input first")
            val health = service.health()
            check(!health.getBoolean("pending") && health.getInt("heldContacts") == 0 && health.getString("fault").isEmpty()) {
                "Release pending or uncertain input before connecting"
            }
            val captureStatus = LocalCaptureService.status()
            val session = captureStatus.getInt("session")
            val frame = LocalCaptureService.latestFrame()
            val size = service.dimensions()
            val orientation = service.rotation()
            check(frame.displayWidth == size.widthPixels && frame.displayHeight == size.heightPixels) {
                "Display dimensions changed"
            }
            val validation = LocalCaptureService.validateInput(
                session,
                0,
                frame.displayWidth,
                frame.displayHeight,
                orientation,
            )
            if (validation is GeometryValidation.Rejected) error(validation.reason)
            return org.json.JSONObject()
                .put("library_path", libPath)
                .put("session", session)
                .put("width", frame.displayWidth)
                .put("height", frame.displayHeight)
                .put("captureWidth", frame.width)
                .put("captureHeight", frame.height)
                .put("display_id", 0)
                .put("orientation", orientation)
                .put("backend", CaptureBackendKind.LOCAL_ACCESSIBILITY.name)
        }
        return if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            resolveLocalAccessibility()
        } else {
            val latch = java.util.concurrent.CountDownLatch(1)
            var result: org.json.JSONObject? = null
            var failure: Throwable? = null
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                try {
                    result = resolveLocalAccessibility()
                } catch (error: Throwable) {
                    failure = error
                } finally {
                    latch.countDown()
                }
            }
            if (!latch.await(2, java.util.concurrent.TimeUnit.SECONDS)) {
                error("Timed out resolving local accessibility controller config")
            }
            failure?.let {
                if (it is RuntimeException) throw it
                throw IllegalStateException(it.message ?: it.javaClass.simpleName, it)
            }
            result ?: error("Local accessibility controller config unavailable")
        }
    }

    /**
     * Direct JNI touch dispatch bypassing `MainActivity` / `wry::MAIN_PIPE` so background Maa runs
     * keep working even after `MainActivity.onDestroy()`. Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun nativeTouchJson(payload: String): String = try {
        val json = org.json.JSONObject(payload)
        val args = LocalTouchArgs().apply {
            displayId = json.optInt("displayId", 0)
            method = json.optInt("method", 6)
            contact = json.optInt("contact", 0)
            x = json.optInt("x", 0)
            y = json.optInt("y", 0)
            width = json.optInt("width", 0)
            height = json.optInt("height", 0)
            captureSession = json.optInt("captureSession", -1)
            inputGeneration = json.optLong("inputGeneration", 0L)
            requiresCapture = true
        }
        dispatchNativeTouch(args)
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    /** Both Maa and FGA enter the same guarded service, including overlay and rotation checks. */
    internal fun dispatchNativeTouch(args: LocalTouchArgs): String {
        return if (args.displayId > 0) {
            VirtualNativeCapture.touch(args)
            ""
        } else {
            val owner = CaptureOwnerTracker.activeOwnerRecord()
            when {
                owner.backend == CaptureBackendKind.LOCAL_SHIZUKU -> {
                    LocalShizukuCapture.touch(args)
                    ""
                }
                owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                    "Refusing default-display touch while virtual display owns capture"
                }
                else -> {
                    val service = LocalInputService.instance
                        ?: return "Enable FGAA local input in Android accessibility settings"
                    if (args.captureSession < 0 || args.inputGeneration <= 0L) {
                        return "Native controller input permission is missing"
                    }
                    val latch = java.util.concurrent.CountDownLatch(1)
                    var failure: String? = null
                    service.touch(args) { error ->
                        failure = error
                        latch.countDown()
                    }
                    if (!latch.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
                        "Local touch dispatch timed out"
                    } else {
                        failure.orEmpty()
                    }
                }
            }
        }
    }

    /**
     * Direct JNI game-launch dispatch bypassing `MainActivity` / `wry::MAIN_PIPE`.
     * Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun nativeStartGameJson(payload: String): String = try {
        val json = org.json.JSONObject(payload)
        val args = NativeStartGameArgs().apply {
            captureSession = json.optInt("captureSession", -1)
            inputGeneration = json.optLong("inputGeneration", 0L)
            displayId = json.optInt("displayId", -1)
            packageName = json.optString("packageName", "")
        }
        if (!io.github.fate_grand_automata.scripts.enums.GameServers.packageNames.containsKey(args.packageName)) {
            "Unsupported game package"
        } else if (args.displayId > 0) {
            VirtualNativeCapture.startGame(args)
            ""
        } else {
            check(args.displayId == 0 && NativeFrameBridge.authorized(args.captureSession, args.inputGeneration)) {
                "Native input permission was revoked"
            }
            val owner = CaptureOwnerTracker.activeOwnerRecord()
            val expectedSession = when (owner.backend) {
                CaptureBackendKind.LOCAL_SHIZUKU -> LocalShizukuCapture.currentSession()
                else -> LocalCaptureService.status().getInt("session")
            }
            check(expectedSession == args.captureSession) {
                "Capture session changed"
            }
            val intent = checkNotNull(applicationContext.packageManager.getLaunchIntentForPackage(args.packageName)) {
                "FGO is not installed"
            }
            applicationContext.startActivity(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
            ""
        }
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    /**
     * Direct JNI touch-release dispatch bypassing `MainActivity` / `wry::MAIN_PIPE`.
     * Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun releaseNativeTouchesDirect(generation: Long): String = try {
        if (VirtualNativeCapture.active() || VirtualNativeCapture.isDraining() || CaptureOwnerTracker.isVirtualOwner()) {
            VirtualNativeCapture.releaseTouches(generation)
            ""
        } else if (LocalShizukuCapture.active() || LocalShizukuCapture.isDraining() || CaptureOwnerTracker.isLocalShizukuOwner()) {
            LocalShizukuCapture.releaseTouches(generation)
            ""
        } else if (!NativeFrameBridge.releaseRequired(generation)) {
            ""
        } else {
            val service = LocalInputService.instance
            if (service == null) {
                ""
            } else {
                val latch = java.util.concurrent.CountDownLatch(1)
                var failure: String? = null
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    if (!NativeFrameBridge.releaseRequired(generation)) {
                        latch.countDown()
                    } else {
                        service.releaseWhenIdle(allowed = { NativeFrameBridge.releaseRequired(generation) }) { error ->
                            failure = error
                            latch.countDown()
                        }
                    }
                }
                if (!latch.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
                    "Local touch release timed out"
                } else {
                    failure.orEmpty()
                }
            }
        }
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    @Synchronized fun install(context: Context) {
        if (installed) return
        nativeDirectory = File(context.applicationInfo.nativeLibraryDir)
        applicationContext = context.applicationContext
        NativeTaskSupervisorRuntime.nativeStopHandler = { instanceId ->
            if (instanceId.isNotEmpty()) requestStop(instanceId) else stopActiveTaskDirect()
        }
        BackgroundPiRecoveryManager.initialize(applicationContext)
        check(bind()) { "Could not initialize the FGA native bridge" }
        syncAvatarVisionSystemProperties()
        if (!memoryCallbacksRegistered) {
            applicationContext.registerComponentCallbacks(memoryCallbacks)
            memoryCallbacksRegistered = true
        }
        installed = true
    }

    @Suppress("unused") // Invoked by Rust JNI on the original Maa callback thread.
    fun run(instanceId: String, context: Long, taskId: Long, node: String,
            name: String, parameter: String, recognitionId: Long): Boolean {
        val parsed = NativeTaskEventAdapter.parseRunParameters(parameter, node, name)
        if (context == 0L || !running.compareAndSet(false, true)) return false
        val detection = parsed.isDetection
        if (detection) {
            activeDetectionTaskId = taskId
            lastDetectionTaskId = taskId
            BattleMemoryLifecycleRuntime.onGuardStateChanged()
        } else {
            executableRunning.set(true)
            lastTaskPhase = "running"
            lastStopReason = ""
            BattleMemoryLifecycleRuntime.onBattleStateChanged(true)
        }
        syncAvatarVisionSystemProperties()
        AndroidOpenCvRuntime.ensureLoaded()
        LocalShizukuCapture.wakePumpIfActive()
        VirtualNativeCapture.wakePumpIfActive()
        activeInstance = instanceId
        var runEpoch = 0L
        var supervisorFinalized = false
        var receivedFinishedEvent = false
        var onDemandBackend: CaptureBackendKind? = null
        fun endOnDemandCaptureIfActive() {
            val active = onDemandBackend ?: return
            onDemandBackend = null
            when (active) {
                CaptureBackendKind.LOCAL_SHIZUKU -> LocalShizukuCapture.endBattleRequests()
                CaptureBackendKind.VIRTUAL_SHIZUKU -> VirtualNativeCapture.endBattleRequests()
                CaptureBackendKind.LOCAL_ACCESSIBILITY -> LocalCaptureService.endBattleRequests()
                CaptureBackendKind.NONE -> Unit
            }
        }
        try {
            val authEpoch = NativeTaskSupervisorRuntime.nextAuthorizedSessionEpoch()
            val accepted = NativeTaskSupervisorRuntime.supervisor.acceptTask(
                instanceId = instanceId,
                nativeTaskId = taskId,
                taskLabel = parsed.taskLabel,
                authorizedSessionEpoch = authEpoch,
                budget = parsed.budget,
                initialPhase = "running",
                initialStepSummary = parsed.taskLabel,
            )
            runEpoch = accepted.runEpoch
            liveStatusStore.beginRun(taskId = taskId, runEpoch = runEpoch, parameter = parameter)
            overlayConsumptionTracker.onNativeRunStarted(instanceId = instanceId, nativeTaskId = taskId, parameter = parameter)
            NativeTaskSupervisorRuntime.supervisor.markRunning(runEpoch, phase = "running", stepSummary = parsed.taskLabel)
            RunControlsCoordinator.refresh()
            // A task can be queued before input permission is revoked and enter
            // this callback afterwards. Publish activeInstance first so a
            // subsequent service teardown cancels us; then validate input.
            // Shizuku backends (LOCAL_SHIZUKU and VIRTUAL_SHIZUKU) do not require accessibility.
            var battleIdentitySnapshot: LongArray? = null
            val action = FgaRunAction({
                // Run inside MaaFgaRunner's initialization boundary so rejection
                // emits its ordered failed terminal event and stops the queue.
                val identity = try {
                    battleIdentity(instanceId)
                } catch (_: UnsatisfiedLinkError) {
                    recordingIdentity(instanceId)
                }
                val session = if (identity != null && (identity.size == 5 || identity.size == 7)) identity[0].toInt() else -1
                NativeTaskReadiness.check(
                    identity = identity,
                    backend = CaptureOwnerTracker.currentBackend(),
                    accessibilityAvailable = LocalInputService.instance != null,
                    localShizukuReady = session >= 0 && LocalShizukuCapture.isInputReady(session),
                    virtualShizukuReady = VirtualNativeCapture.active(),
                )
                if (battleIdentitySnapshot == null) battleIdentitySnapshot = identity
                FgaStorageLocation.forRun(applicationContext)
            }, true, startRecording = { _, storage ->
                // Recording reads the frame independently of FGA observations.
                endOnDemandCaptureIfActive()
                recordingActive.set(true)
                BattleMemoryLifecycleRuntime.onGuardStateChanged()
                val directory = storage.recordingDirectory()
                val source = NativeRecordingSource.factory(instanceId)
                try {
                    io.github.fgaa.host.RecordingWorker.start(source = source, sink = { width, height, fps ->
                        AndroidVideoRecording(directory, width, height, fps)
                    })
                } catch (error: Throwable) {
                    recordingActive.set(false)
                    BattleMemoryLifecycleRuntime.onGuardStateChanged()
                    throw error
                }
            }, navigationRoot = File(applicationContext.filesDir, "data/fgaa/navigation").toPath(),
                battleDeviceFactory = {
                    val identity = checkNotNull(battleIdentitySnapshot)
                    NativeBattleDevice.open(
                        identity, accepted.runEpoch,
                        NativeTaskSupervisorRuntime.supervisor::snapshot,
                    ).also { device ->
                        if (device != null &&
                            !System.getProperty("fgaa.battle.continuousCapture").toBoolean()) {
                            val session = identity[0].toInt()
                            when (device.backend) {
                                CaptureBackendKind.LOCAL_SHIZUKU -> {
                                    LocalShizukuCapture.beginBattleRequests(session)
                                    onDemandBackend = CaptureBackendKind.LOCAL_SHIZUKU
                                }
                                CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                                    VirtualNativeCapture.beginBattleRequests(session)
                                    onDemandBackend = CaptureBackendKind.VIRTUAL_SHIZUKU
                                }
                                CaptureBackendKind.LOCAL_ACCESSIBILITY -> {
                                    LocalCaptureService.beginBattleRequests(session)
                                    onDemandBackend = CaptureBackendKind.LOCAL_ACCESSIBILITY
                                }
                                CaptureBackendKind.NONE -> Unit
                            }
                        }
                        FgaaLog.i("Battle device: ${device?.backend ?: "Maa Controller"}")
                    }
                },
                maaDirectory = effectiveMaaDirectory(),
                dataDirectory = applicationContext.filesDir.toPath()) { event ->
                val eventName = (event["event"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val payload = event["payload"] as? JsonObject
                if (eventName == "finished") {
                    receivedFinishedEvent = true
                }
                if (detection && eventName == "finished") {
                    detectionResults.put(taskId, event.toString())
                }
                if (eventName == "overlayVisibility") {
                    activeControl?.let { current ->
                        val nativeId = (event["nativeTaskId"] as? JsonPrimitive)?.contentOrNull
                        if (nativeId == current.taskId.toString()) {
                            current.overlayHidden = (payload?.get("hidden") as? JsonPrimitive)?.contentOrNull == "true"
                            RunControlsCoordinator.refresh()
                        }
                    }
                }
                val (previousStatus, updatedStatus) = liveStatusStore.applyEvent(
                    taskId = taskId,
                    runEpoch = runEpoch,
                    isDetection = detection,
                    event = event,
                )
                if (eventName == "finished") {
                    NativeRunOutcomeLogger.formatFinishedFailureLog(
                        taskId = taskId,
                        event = event,
                        isDetection = detection,
                        fallbackMode = updatedStatus.mode,
                    )?.let { FgaaLog.w(it) }
                }
                ensureOverlayOptionsStore()?.let { store ->
                    runCatching { overlayConsumptionTracker.onEvent(instanceId, taskId, event, store) }
                        .onFailure { android.util.Log.w("FGAA", "Overlay option auto-decrement failed", it) }
                }
                val applied = NativeTaskEventAdapter.applyEvent(NativeTaskSupervisorRuntime.supervisor, runEpoch, event)
                if (applied.finalized) {
                    supervisorFinalized = true
                }
                if (!detection) {
                    applied.lastTaskPhase?.let { lastTaskPhase = it }
                    applied.lastStopReason?.let { lastStopReason = it }
                }
                applied.pausedState?.let { isPaused ->
                    activeControl?.let { current ->
                        current.paused = isPaused
                        current.pending = false
                    }
                    RunControlsCoordinator.refresh()
                }
                if (applied.pausedState == null && updatedStatus != previousStatus) {
                    RunControlsCoordinator.refresh()
                }
                emit(instanceId, event.toString())
            }
            activeControl = ActiveControl(instanceId, taskId, runEpoch, action)
            return dispatcher.callback("FGAA_RUN", action::execute) { _, error ->
                FgaaLog.w(NativeRunOutcomeLogger.formatAgentErrorLog(taskId, error))
                emit(instanceId, buildJsonObject {
                    put("protocol", 1); put("event", "agentError")
                    put("action", "FGAA_RUN"); put("message", error.message.orEmpty().take(4096))
                }.toString())
            }.invoke(Pointer(context), taskId, node, name, parameter, recognitionId, null, null).toInt() != 0
        } finally {
            endOnDemandCaptureIfActive()
            var fallbackReason = ""
            var fallbackStatus = ""
            if (runEpoch > 0L && !supervisorFinalized) {
                val snap = NativeTaskSupervisorRuntime.supervisor.snapshot()
                val terminalState = if (snap.cancelRequested) SupervisedTaskState.STOPPED else SupervisedTaskState.FAILED
                fallbackReason = if (detection) "" else lastStopReason.ifEmpty { snap.cancelReason }
                fallbackStatus = if (terminalState == SupervisedTaskState.STOPPED) "stopped" else "failed"
                if (!receivedFinishedEvent && terminalState == SupervisedTaskState.FAILED) {
                    FgaaLog.w(
                        "FGAA_RUN exited without finished event taskId=$taskId status=$fallbackStatus reason=${fallbackReason.ifEmpty { "unknown" }}",
                    )
                }
                NativeTaskSupervisorRuntime.supervisor.completeTask(
                    runEpoch = runEpoch,
                    terminalState = terminalState,
                    reason = fallbackReason,
                    preserveConnection = true,
                )
            }
            // Complete ALL task teardown BEFORE releasing `running` so a newly entering task
            // can never race with or be clobbered by stale cleanup (Astra P1 #14).
            overlayConsumptionTracker.onNativeRunEnded(instanceId, taskId)
            liveStatusStore.finishRun(
                taskId = taskId,
                runEpoch = runEpoch,
                isDetection = detection,
                fallbackReason = fallbackReason,
                fallbackStatus = fallbackStatus,
                receivedFinishedEvent = receivedFinishedEvent,
            )
            activeControl = null
            activeInstance = null
            recordingActive.set(false)
            if (detection) {
                if (activeDetectionTaskId == taskId) {
                    activeDetectionTaskId = -1L
                }
                BattleMemoryLifecycleRuntime.onGuardStateChanged()
            } else {
                executableRunning.set(false)
                BattleMemoryLifecycleRuntime.onBattleStateChanged(false)
            }
            if (!detection && !parsed.isSkipStory) {
                ScreensaverRuntime.onTaskEnded()
            }
            running.set(false)
            LocalShizukuCapture.onConsumersIdleChanged()
            RunControlsCoordinator.refresh()
        }
    }
}




