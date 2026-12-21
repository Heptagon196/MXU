package io.github.heptagon196.fgaa

import android.content.Context
import android.os.Build
import android.os.SystemClock
import androidx.javascriptengine.IsolateStartupParameters
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import java.io.Closeable
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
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

/**
 * Capability report for the on-demand Android headless Pi runtime backed by `androidx.javascriptengine`.
 */
data class HeadlessPiCapabilities(
    val ready: Boolean,
    val reason: String,
    val sandboxSupported: Boolean,
    val bundleAssetPresent: Boolean,
    val bundleBytes: Long,
    val piCoreVersion: String = "1.10.0",
    val maxHeapBytes: Long = HeadlessPiSandbox.DEFAULT_MAX_HEAP_BYTES,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("ready", ready)
        put("reason", reason)
        put("sandboxSupported", sandboxSupported)
        put("bundleAssetPresent", bundleAssetPresent)
        put("bundleBytes", bundleBytes)
        put("piCoreVersion", piCoreVersion)
        put("maxHeapBytes", maxHeapBytes)
    }
}

/** Structured result returned from `globalThis.__FGAA_HEADLESS_PI__.ping()`. */
data class HeadlessPiPingInfo(
    val ok: Boolean,
    val piCoreVersion: String,
    val bundleVersion: String,
    val skillCount: Int,
    val toolCount: Int,
    val hasTextEncoder: Boolean,
    val hasAbortController: Boolean,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("ok", ok)
        put("piCoreVersion", piCoreVersion)
        put("bundleVersion", bundleVersion)
        put("skillCount", skillCount)
        put("toolCount", toolCount)
        put("hasTextEncoder", hasTextEncoder)
        put("hasAbortController", hasAbortController)
    }
}

/** Single structured host-call envelope returned to the Pi bundle via `resumeHostCall`. */
data class HostCallResult(
    val ok: Boolean,
    val data: JsonElement? = null,
    val error: String? = null,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        if (data != null) put("data", data)
        if (!error.isNullOrBlank()) put("error", error)
    }.toString()
}

/** Audit event recorded during a headless Pi recovery session. */
data class HeadlessPiEvent(
    val seq: Int,
    val ts: Long,
    val kind: String,
    val detail: String,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("seq", seq)
        put("ts", ts)
        put("kind", kind)
        put("detail", detail)
    }
}

/** Terminal result of executing one on-demand headless Pi recovery session. */
data class HeadlessPiSessionResult(
    val status: String,
    val sessionId: String,
    val runId: String,
    val incidentId: String,
    val outcome: String,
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
    val ping: HeadlessPiPingInfo? = null,
    val events: List<HeadlessPiEvent> = emptyList(),
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("status", status)
        put("sessionId", sessionId)
        put("runId", runId)
        put("incidentId", incidentId)
        put("outcome", outcome)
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
        if (ping != null) put("ping", ping.toJson()) else put("ping", JsonNull)
        put("events", buildJsonArray { events.forEach { add(it.toJson()) } })
    }
}

/**
 * Abstraction over a single-use isolated V8 execution context hosting `fgaa-pi-headless.js`.
 * Implemented by [AndroidJavaScriptIsolateDriver] on Android devices and fakes in JVM unit tests.
 */
interface PiJsIsolateDriver : Closeable {
    val sandboxStartupMs: Long
    val bundleLoadMs: Long
    val isClosed: Boolean

    fun ping(): String
    fun startRecoverySession(requestJson: String): String
    fun resumeHostCall(sessionId: String, callId: String, resultJson: String): String
    fun cancelSession(sessionId: String, reason: String): String
    fun getSessionState(sessionId: String): String
}

/**
 * Strictly isolated host gateway invoked by [HeadlessPiStepEngine] when the headless Pi bundle yields
 * an `awaiting_host` step. API keys never cross into the JS isolate; raw controller handles never cross.
 */
interface HeadlessPiHostGateway {
    fun executeLlmChat(requestId: String, payload: JsonObject): HostCallResult
    fun cancelLlmChat(requestId: String): Boolean
    fun captureFrame(sessionId: String, runId: String, payload: JsonObject): HostCallResult
    fun clickTarget(sessionId: String, runId: String, payload: JsonObject): HostCallResult
    fun recordEvent(sessionId: String, runId: String, payload: JsonObject)
}

/**
 * On-demand Android `androidx.javascriptengine` (out-of-process sandboxed V8) driver.
 * Never kept resident: caller creates a fresh instance for a single recovery session and always
 * closes both [JavaScriptIsolate] and [JavaScriptSandbox] in `finally` or on immediate cancellation.
 */
class AndroidJavaScriptIsolateDriver private constructor(
    private val sandbox: JavaScriptSandbox,
    private val isolate: JavaScriptIsolate,
    override val sandboxStartupMs: Long,
    override val bundleLoadMs: Long,
    private val evalTimeoutSec: Long = DEFAULT_EVAL_TIMEOUT_SEC,
) : PiJsIsolateDriver {
    private val closeLock = Any()
    private val closed = AtomicBoolean(false)

    override val isClosed: Boolean
        get() = closed.get()

    override fun ping(): String = evalJs("globalThis.__FGAA_HEADLESS_PI__.ping()")

    override fun startRecoverySession(requestJson: String): String =
        evalJs("globalThis.__FGAA_HEADLESS_PI__.startRecoverySession(${jsStringLiteral(requestJson)})")

    override fun resumeHostCall(sessionId: String, callId: String, resultJson: String): String =
        evalJs(
            "globalThis.__FGAA_HEADLESS_PI__.resumeHostCall(" +
                "${jsStringLiteral(sessionId)},${jsStringLiteral(callId)},${jsStringLiteral(resultJson)})",
        )

    override fun cancelSession(sessionId: String, reason: String): String =
        evalJs(
            "globalThis.__FGAA_HEADLESS_PI__.cancelSession(" +
                "${jsStringLiteral(sessionId)},${jsStringLiteral(reason)})",
        )

    override fun getSessionState(sessionId: String): String =
        evalJs("globalThis.__FGAA_HEADLESS_PI__.getSessionState(${jsStringLiteral(sessionId)})")

    private fun evalJs(script: String): String {
        check(!closed.get()) { "Headless Pi V8 isolate has already been closed" }
        val future = isolate.evaluateJavaScriptAsync(script)
        return future.get(evalTimeoutSec, TimeUnit.SECONDS)
            ?: throw IllegalStateException("Headless Pi V8 isolate returned null")
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        synchronized(closeLock) {
            runCatching { isolate.close() }
            runCatching { sandbox.close() }
        }
    }

    companion object {
        private const val CONNECT_TIMEOUT_SEC = 15L
        private const val BUNDLE_LOAD_TIMEOUT_SEC = 20L
        private const val DEFAULT_EVAL_TIMEOUT_SEC = 30L

        fun open(
            context: Context,
            assetPath: String = HeadlessPiSandbox.BUNDLE_ASSET_PATH,
            maxHeapBytes: Long = HeadlessPiSandbox.DEFAULT_MAX_HEAP_BYTES,
        ): AndroidJavaScriptIsolateDriver {
            check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                "Android JavaScriptSandbox requires Android 8.0 (API 26) or higher"
            }
            val appCtx = context.applicationContext
            check(JavaScriptSandbox.isSupported()) {
                "Android JavaScriptSandbox is not supported on this device/WebView"
            }

            val connectStart = SystemClock.elapsedRealtime()
            val sandbox = JavaScriptSandbox.createConnectedInstanceAsync(appCtx)
                .get(CONNECT_TIMEOUT_SEC, TimeUnit.SECONDS)
            val isolate = try {
                if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_ISOLATE_MAX_HEAP_SIZE)) {
                    val params = IsolateStartupParameters().apply {
                        setMaxHeapSizeBytes(maxHeapBytes)
                    }
                    sandbox.createIsolate(params)
                } else {
                    sandbox.createIsolate()
                }
            } catch (error: Throwable) {
                runCatching { sandbox.close() }
                throw error
            }
            val startupMs = (SystemClock.elapsedRealtime() - connectStart).coerceAtLeast(0L)

            val loadStart = SystemClock.elapsedRealtime()
            try {
                val bundleBytes = appCtx.assets.open(assetPath).use { it.readBytes() }
                check(bundleBytes.isNotEmpty()) { "Headless Pi bundle asset is empty: $assetPath" }
                val loadFuture = if (bundleBytes.size > 512 * 1024 &&
                    sandbox.isFeatureSupported(
                        JavaScriptSandbox.JS_FEATURE_EVALUATE_WITHOUT_TRANSACTION_LIMIT,
                    )
                ) {
                    val tempFile = java.io.File(appCtx.cacheDir, "fgaa-pi-headless-load.js")
                    tempFile.writeBytes(bundleBytes)
                    val pfd = android.os.ParcelFileDescriptor.open(
                        tempFile,
                        android.os.ParcelFileDescriptor.MODE_READ_ONLY,
                    )
                    try {
                        isolate.evaluateJavaScriptAsync(pfd)
                    } finally {
                        runCatching { pfd.close() }
                        runCatching { tempFile.delete() }
                    }
                } else {
                    isolate.evaluateJavaScriptAsync(bundleBytes.toString(Charsets.UTF_8))
                }
                loadFuture.get(BUNDLE_LOAD_TIMEOUT_SEC, TimeUnit.SECONDS)
            } catch (error: Throwable) {
                runCatching { isolate.close() }
                runCatching { sandbox.close() }
                throw error
            }
            val bundleLoadMs = (SystemClock.elapsedRealtime() - loadStart).coerceAtLeast(0L)
            return AndroidJavaScriptIsolateDriver(
                sandbox = sandbox,
                isolate = isolate,
                sandboxStartupMs = startupMs,
                bundleLoadMs = bundleLoadMs,
            )
        }

        internal fun jsStringLiteral(value: String): String {
            val sb = StringBuilder(value.length + 16)
            sb.append('"')
            for (ch in value) {
                when (ch) {
                    '\\' -> sb.append("\\\\")
                    '"' -> sb.append("\\\"")
                    '\n' -> sb.append("\\n")
                    '\r' -> sb.append("\\r")
                    '\t' -> sb.append("\\t")
                    '\b' -> sb.append("\\b")
                    '\u000C' -> sb.append("\\f")
                    '\u2028' -> sb.append("\\u2028")
                    '\u2029' -> sb.append("\\u2029")
                    else -> if (ch.code < 0x20) {
                        sb.append(String.format(java.util.Locale.US, "\\u%04x", ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
            sb.append('"')
            return sb.toString()
        }
    }
}

/**
 * Pure JVM-testable stepping engine driving the `globalThis.__FGAA_HEADLESS_PI__` RPC protocol.
 * Guarantees:
 * - Zero resident V8 sandbox after completion/failure/cancellation (`driver.close()` always executes).
 * - Immediate cancellation interrupts active Rust HTTP requests (`cancelLlmChat`), signals JS
 *   `cancelSession`, closes the V8 isolate, and guarantees 0 late clicks via `clickGateLock`.
 * - Enforces hard step and click budgets regardless of model output.
 */
class HeadlessPiStepEngine(
    private val driverFactory: () -> PiJsIsolateDriver,
    private val hostGateway: HeadlessPiHostGateway,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val onProgress: ((phase: String, summary: String) -> Unit)? = null,
) {
    private val cancelled = AtomicBoolean(false)
    private val cancelReasonRef = AtomicReference("")
    private val activeDriverRef = AtomicReference<PiJsIsolateDriver?>(null)
    private val activeLlmRequestIdRef = AtomicReference<String?>(null)
    private val activeSessionIdRef = AtomicReference<String?>(null)
    private val clickGateLock = Any()
    private val lateClicksBlocked = AtomicInteger(0)

    fun isCancelled(): Boolean = cancelled.get()

    /**
     * Immediately cancels the running recovery session from any thread (e.g. notification `stop-task`,
     * service disconnect, or user cancel). Never blocks waiting for a slow HTTP response.
     */
    fun cancel(reason: String = "user_requested") {
        val sanitized = reason.ifBlank { "user_requested" }
        cancelReasonRef.compareAndSet("", sanitized)
        val firstCancel = cancelled.compareAndSet(false, true)
        activeLlmRequestIdRef.get()?.let { reqId ->
            runCatching { hostGateway.cancelLlmChat(reqId) }
        }
        if (firstCancel) {
            // Closing the isolate immediately interrupts any in-progress JS evaluation in V8.
            activeDriverRef.get()?.let { driver ->
                runCatching { driver.close() }
            }
        }
    }

    fun execute(request: JsonObject, maxStepsOverride: Int = 24, maxClicksOverride: Int = 2): HeadlessPiSessionResult {
        val startedAt = clockMs()
        val sessionId = request.str("sessionId").orEmpty().ifBlank { "pi-sess-$startedAt" }
        val runId = request.str("runId").orEmpty().ifBlank { "run-unknown" }
        val incidentId = request.str("incidentId").orEmpty().ifBlank { "inc-$startedAt" }
        val maxSteps = (request.int("maxSteps") ?: maxStepsOverride).coerceIn(1, 64)
        val maxClicks = (request.int("maxClicks") ?: maxClicksOverride).coerceIn(0, 10)
        activeSessionIdRef.set(sessionId)

        val events = mutableListOf<HeadlessPiEvent>()
        fun addEvent(kind: String, detail: String) {
            events.add(HeadlessPiEvent(seq = events.size + 1, ts = clockMs(), kind = kind, detail = detail))
        }

        if (cancelled.get()) {
            val reason = cancelReasonRef.get().ifBlank { "cancelled_before_start" }
            addEvent("cancelled", reason)
            return HeadlessPiSessionResult(
                status = "cancelled",
                sessionId = sessionId,
                runId = runId,
                incidentId = incidentId,
                outcome = "cancelled",
                actionsExecuted = 0,
                toolCallsCount = 0,
                modelCallsCount = 0,
                lateClicksBlocked = lateClicksBlocked.get(),
                sandboxStartupMs = 0L,
                bundleLoadMs = 0L,
                totalDurationMs = (clockMs() - startedAt).coerceAtLeast(0L),
                assistantSummary = "",
                errorCode = "CANCELLED",
                errorMessage = reason,
                ping = null,
                events = events,
            )
        }

        var driver: PiJsIsolateDriver? = null
        var sandboxStartupMs = 0L
        var bundleLoadMs = 0L
        var pingInfo: HeadlessPiPingInfo? = null
        var modelCalls = 0
        var toolCalls = 0
        var actionsExecuted = 0

        try {
            onProgress?.invoke("ai_recovery", "Starting isolated V8 Pi sandbox")
            driver = driverFactory()
            activeDriverRef.set(driver)
            sandboxStartupMs = driver.sandboxStartupMs
            bundleLoadMs = driver.bundleLoadMs
            addEvent("sandbox_started", "startupMs=$sandboxStartupMs bundleLoadMs=$bundleLoadMs")

            if (cancelled.get()) {
                return buildCancelledResult(
                    sessionId, runId, incidentId, actionsExecuted, toolCalls, modelCalls,
                    sandboxStartupMs, bundleLoadMs, startedAt, pingInfo, events,
                )
            }

            val pingRaw = driver.ping()
            pingInfo = parsePingInfo(pingRaw)
            check(pingInfo.ok) { "Headless Pi ping returned ok=false: $pingRaw" }
            addEvent(
                "pi_loaded",
                "piCore=${pingInfo.piCoreVersion} skills=${pingInfo.skillCount} tools=${pingInfo.toolCount}",
            )
            onProgress?.invoke("ai_recovery", "Pi ${pingInfo.piCoreVersion} ready; analyzing incident")

            var stepRaw = driver.startRecoverySession(request.toString())
            var stepLoopCount = 0

            while (true) {
                if (cancelled.get()) {
                    tryCancelInIsolate(driver, sessionId)
                    return buildCancelledResult(
                        sessionId, runId, incidentId, actionsExecuted, toolCalls, modelCalls,
                        sandboxStartupMs, bundleLoadMs, startedAt, pingInfo, events,
                    )
                }

                val stepObj = parseJsonObject(stepRaw)
                val status = stepObj.str("status").orEmpty()

                if (status != "awaiting_host") {
                    mergeBundleEvents(stepObj, events)
                    val totalDurationMs = (clockMs() - startedAt).coerceAtLeast(0L)
                    val resolvedStatus = when (status) {
                        "completed", "cancelled", "failed" -> status
                        else -> if (cancelled.get()) "cancelled" else "failed"
                    }
                    return HeadlessPiSessionResult(
                        status = resolvedStatus,
                        sessionId = stepObj.str("sessionId") ?: sessionId,
                        runId = stepObj.str("runId") ?: runId,
                        incidentId = stepObj.str("incidentId") ?: incidentId,
                        outcome = stepObj.str("outcome") ?: resolvedStatus,
                        actionsExecuted = maxOf(actionsExecuted, stepObj.int("actionsExecuted") ?: 0),
                        toolCallsCount = maxOf(toolCalls, stepObj.int("toolCallsCount") ?: 0),
                        modelCallsCount = maxOf(modelCalls, stepObj.int("modelCallsCount") ?: 0),
                        lateClicksBlocked = lateClicksBlocked.get(),
                        sandboxStartupMs = sandboxStartupMs,
                        bundleLoadMs = bundleLoadMs,
                        totalDurationMs = totalDurationMs,
                        assistantSummary = stepObj.str("assistantSummary").orEmpty(),
                        errorCode = stepObj.str("errorCode"),
                        errorMessage = stepObj.str("errorMessage"),
                        ping = pingInfo,
                        events = events,
                    )
                }

                stepLoopCount++
                if (stepLoopCount > maxSteps) {
                    val reason = "Headless Pi step budget exceeded ($maxSteps)"
                    addEvent("budget_exceeded", reason)
                    tryCancelInIsolate(driver, sessionId, reason)
                    return HeadlessPiSessionResult(
                        status = "failed",
                        sessionId = sessionId,
                        runId = runId,
                        incidentId = incidentId,
                        outcome = "budget_exceeded",
                        actionsExecuted = actionsExecuted,
                        toolCallsCount = toolCalls,
                        modelCallsCount = modelCalls,
                        lateClicksBlocked = lateClicksBlocked.get(),
                        sandboxStartupMs = sandboxStartupMs,
                        bundleLoadMs = bundleLoadMs,
                        totalDurationMs = (clockMs() - startedAt).coerceAtLeast(0L),
                        assistantSummary = "",
                        errorCode = "STEP_BUDGET_EXCEEDED",
                        errorMessage = reason,
                        ping = pingInfo,
                        events = events,
                    )
                }

                val hostCall = stepObj.obj("hostCall")
                    ?: throw IllegalStateException("awaiting_host response missing hostCall: $stepRaw")
                val callId = hostCall.str("callId").orEmpty()
                val kind = hostCall.str("kind").orEmpty()
                val payload = hostCall.obj("payload") ?: JsonObject(emptyMap())

                val hostResult: HostCallResult = when (kind) {
                    "llm_chat" -> {
                        val reqId = payload.str("requestId").orEmpty()
                            .ifBlank { "headless_${sessionId}_m${modelCalls + 1}" }
                        modelCalls++
                        addEvent("llm_chat_start", "callId=$callId requestId=$reqId")
                        onProgress?.invoke("ai_recovery", "Pi calling model (#$modelCalls)")
                        activeLlmRequestIdRef.set(reqId)
                        try {
                            if (cancelled.get()) {
                                HostCallResult(ok = false, error = "AI_CANCELLED: ${cancelReasonRef.get()}")
                            } else {
                                hostGateway.executeLlmChat(reqId, payload)
                            }
                        } finally {
                            activeLlmRequestIdRef.compareAndSet(reqId, null)
                        }.also { res ->
                            addEvent("llm_chat_done", "ok=${res.ok} requestId=$reqId")
                        }
                    }

                    "capture_frame" -> {
                        toolCalls++
                        addEvent("capture_frame", "callId=$callId")
                        if (cancelled.get()) {
                            HostCallResult(ok = false, error = "CANCELLED: ${cancelReasonRef.get()}")
                        } else {
                            hostGateway.captureFrame(sessionId, runId, payload)
                        }
                    }

                    "click_target" -> {
                        toolCalls++
                        synchronized(clickGateLock) {
                            if (cancelled.get()) {
                                lateClicksBlocked.incrementAndGet()
                                addEvent("late_click_blocked", "callId=$callId reason=${cancelReasonRef.get()}")
                                HostCallResult(ok = false, error = "CANCELLED_NO_LATE_CLICK: ${cancelReasonRef.get()}")
                            } else if (actionsExecuted >= maxClicks) {
                                lateClicksBlocked.incrementAndGet()
                                addEvent("click_budget_blocked", "callId=$callId executed=$actionsExecuted max=$maxClicks")
                                HostCallResult(ok = false, error = "CLICK_BUDGET_EXCEEDED: maxClicks=$maxClicks")
                            } else {
                                onProgress?.invoke("ai_recovery", "Pi executing guarded recovery action")
                                val clickRes = hostGateway.clickTarget(sessionId, runId, payload)
                                if (clickRes.ok) {
                                    actionsExecuted++
                                    addEvent("click_target_ok", "callId=$callId actionsExecuted=$actionsExecuted")
                                } else {
                                    addEvent("click_target_rejected", "callId=$callId error=${clickRes.error}")
                                }
                                clickRes
                            }
                        }
                    }

                    "record_event" -> {
                        val detail = payload.str("detail") ?: payload.str("message") ?: payload.toString().take(160)
                        addEvent("bundle_event", detail)
                        runCatching { hostGateway.recordEvent(sessionId, runId, payload) }
                        HostCallResult(ok = true, data = buildJsonObject { put("recorded", true) })
                    }

                    else -> {
                        addEvent("unknown_host_call", "kind=$kind")
                        HostCallResult(ok = false, error = "Unsupported hostCall kind: $kind")
                    }
                }

                if (cancelled.get()) {
                    tryCancelInIsolate(driver, sessionId)
                    return buildCancelledResult(
                        sessionId, runId, incidentId, actionsExecuted, toolCalls, modelCalls,
                        sandboxStartupMs, bundleLoadMs, startedAt, pingInfo, events,
                    )
                }

                stepRaw = driver.resumeHostCall(sessionId, callId, hostResult.toJsonString())
            }
        } catch (error: Throwable) {
            if (cancelled.get()) {
                return buildCancelledResult(
                    sessionId, runId, incidentId, actionsExecuted, toolCalls, modelCalls,
                    sandboxStartupMs, bundleLoadMs, startedAt, pingInfo, events,
                )
            }
            val msg = error.message ?: error.javaClass.simpleName
            addEvent("error", msg)
            return HeadlessPiSessionResult(
                status = "failed",
                sessionId = sessionId,
                runId = runId,
                incidentId = incidentId,
                outcome = "failed",
                actionsExecuted = actionsExecuted,
                toolCallsCount = toolCalls,
                modelCallsCount = modelCalls,
                lateClicksBlocked = lateClicksBlocked.get(),
                sandboxStartupMs = sandboxStartupMs,
                bundleLoadMs = bundleLoadMs,
                totalDurationMs = (clockMs() - startedAt).coerceAtLeast(0L),
                assistantSummary = "",
                errorCode = "SANDBOX_EXECUTION_ERROR",
                errorMessage = msg,
                ping = pingInfo,
                events = events,
            )
        } finally {
            activeLlmRequestIdRef.getAndSet(null)?.let { reqId ->
                if (cancelled.get()) {
                    runCatching { hostGateway.cancelLlmChat(reqId) }
                }
            }
            activeDriverRef.set(null)
            runCatching { driver?.close() }
            addEvent("sandbox_closed", "closed=true")
        }
    }

    private fun tryCancelInIsolate(
        driver: PiJsIsolateDriver,
        sessionId: String,
        overrideReason: String? = null,
    ) {
        if (!driver.isClosed) {
            val reason = overrideReason ?: cancelReasonRef.get().ifBlank { "cancelled" }
            runCatching { driver.cancelSession(sessionId, reason) }
        }
    }

    private fun buildCancelledResult(
        sessionId: String,
        runId: String,
        incidentId: String,
        actionsExecuted: Int,
        toolCalls: Int,
        modelCalls: Int,
        sandboxStartupMs: Long,
        bundleLoadMs: Long,
        startedAt: Long,
        pingInfo: HeadlessPiPingInfo?,
        events: MutableList<HeadlessPiEvent>,
    ): HeadlessPiSessionResult {
        val reason = cancelReasonRef.get().ifBlank { "cancelled" }
        events.add(HeadlessPiEvent(seq = events.size + 1, ts = clockMs(), kind = "cancelled", detail = reason))
        return HeadlessPiSessionResult(
            status = "cancelled",
            sessionId = sessionId,
            runId = runId,
            incidentId = incidentId,
            outcome = "cancelled",
            actionsExecuted = actionsExecuted,
            toolCallsCount = toolCalls,
            modelCallsCount = modelCalls,
            lateClicksBlocked = lateClicksBlocked.get(),
            sandboxStartupMs = sandboxStartupMs,
            bundleLoadMs = bundleLoadMs,
            totalDurationMs = (clockMs() - startedAt).coerceAtLeast(0L),
            assistantSummary = "",
            errorCode = "CANCELLED",
            errorMessage = reason,
            ping = pingInfo,
            events = events,
        )
    }

    private fun mergeBundleEvents(stepObj: JsonObject, target: MutableList<HeadlessPiEvent>) {
        val arr = stepObj["events"] as? JsonArray ?: return
        for (el in arr) {
            val obj = el as? JsonObject ?: continue
            val kind = obj.str("kind") ?: continue
            val detailEl = obj["detail"]
            val detail = when (detailEl) {
                is JsonPrimitive -> detailEl.contentOrNull.orEmpty()
                null -> ""
                else -> detailEl.toString()
            }
            val ts = (obj["ts"] as? JsonPrimitive)?.longOrNull ?: clockMs()
            target.add(HeadlessPiEvent(seq = target.size + 1, ts = ts, kind = "pi:$kind", detail = detail))
        }
    }

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        fun parseJsonObject(raw: String): JsonObject =
            json.parseToJsonElement(raw).jsonObject

        fun parsePingInfo(raw: String): HeadlessPiPingInfo {
            val obj = parseJsonObject(raw)
            return HeadlessPiPingInfo(
                ok = obj.bool("ok") ?: false,
                piCoreVersion = obj.str("piCoreVersion") ?: "unknown",
                bundleVersion = obj.str("bundleVersion") ?: "1",
                skillCount = obj.int("skillCount") ?: 0,
                toolCount = obj.int("toolCount") ?: 0,
                hasTextEncoder = obj.bool("hasTextEncoder") ?: false,
                hasAbortController = obj.bool("hasAbortController") ?: false,
            )
        }

        private fun JsonObject.str(key: String): String? =
            (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

        private fun JsonObject.int(key: String): Int? =
            (this[key] as? JsonPrimitive)?.intOrNull

        private fun JsonObject.bool(key: String): Boolean? =
            (this[key] as? JsonPrimitive)?.booleanOrNull

        private fun JsonObject.obj(key: String): JsonObject? =
            this[key] as? JsonObject
    }
}

/**
 * Entry point for probing `androidx.javascriptengine` capabilities and opening on-demand
 * V8 sandbox isolates for headless Pi execution.
 */
object HeadlessPiSandbox {
    const val BUNDLE_ASSET_PATH = "pi-headless/fgaa-pi-headless.js"
    const val DEFAULT_MAX_HEAP_BYTES = 64L * 1024L * 1024L

    fun probeCapabilities(context: Context): HeadlessPiCapabilities {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return HeadlessPiCapabilities(
                ready = false,
                reason = "android_javascriptengine_requires_api_26",
                sandboxSupported = false,
                bundleAssetPresent = false,
                bundleBytes = 0L,
            )
        }
        val appCtx = context.applicationContext
        val sandboxSupported = runCatching { JavaScriptSandbox.isSupported() }
            .getOrElse { error ->
                return HeadlessPiCapabilities(
                    ready = false,
                    reason = "android_javascriptengine_probe_error:${error.javaClass.simpleName}",
                    sandboxSupported = false,
                    bundleAssetPresent = false,
                    bundleBytes = 0L,
                )
            }

        var bundleBytes = 0L
        val assetPresent = runCatching {
            appCtx.assets.open(BUNDLE_ASSET_PATH).use { stream ->
                val buf = ByteArray(8192)
                var total = 0L
                while (true) {
                    val n = stream.read(buf)
                    if (n <= 0) break
                    total += n
                }
                bundleBytes = total
                total > 0L
            }
        }.getOrDefault(false)

        val (ready, reason) = when {
            !sandboxSupported -> false to "android_javascriptengine_unsupported"
            !assetPresent -> false to "android_headless_pi_bundle_missing"
            else -> true to "android_javascriptengine_v8_ready"
        }
        return HeadlessPiCapabilities(
            ready = ready,
            reason = reason,
            sandboxSupported = sandboxSupported,
            bundleAssetPresent = assetPresent,
            bundleBytes = bundleBytes,
        )
    }

    fun openOnDemandIsolate(
        context: Context,
        maxHeapBytes: Long = DEFAULT_MAX_HEAP_BYTES,
    ): AndroidJavaScriptIsolateDriver = AndroidJavaScriptIsolateDriver.open(
        context = context,
        assetPath = BUNDLE_ASSET_PATH,
        maxHeapBytes = maxHeapBytes,
    )
}
