package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.ArrayDeque
import kotlin.math.ceil

/** Single observed Android tap telemetry record. */
data class TapTelemetrySample(
    val sampleId: Long,
    val recordedAtMs: Long,
    val displayId: Int,
    val contact: Int,
    val connectionMode: TapConnectionMode,
    val focusState: TapFocusState,
    val timingMode: TapTimingMode,
    val gestureKind: TapGestureKind,
    val pressDownToUpMs: Long,
    val pressUpToFrameChangeMs: Long?,
    val renderFps: Double?,
    val captureFps: Double?,
)

/** Aggregated telemetry summary for diagnostics and M2 experiment evaluation. */
data class TapTelemetrySummary(
    val activeTimingMode: TapTimingMode,
    val capacity: Int,
    val sampleCount: Int,
    val shortTapCount: Int,
    val nonShortTapCount: Int,
    val cancelledCount: Int,
    val observedFrameChangeCount: Int,
    val pressDurationMedianMs: Long?,
    val pressDurationP95Ms: Long?,
    val upToFrameChangeMedianMs: Long?,
    val upToFrameChangeP95Ms: Long?,
    val latestRenderFps: Double?,
    val latestCaptureFps: Double?,
    val byConnectionMode: Map<TapConnectionMode, Int>,
    val byFocusState: Map<TapFocusState, Int>,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("activeTimingMode", activeTimingMode.name)
        put("capacity", capacity)
        put("sampleCount", sampleCount)
        put("shortTapCount", shortTapCount)
        put("nonShortTapCount", nonShortTapCount)
        put("cancelledCount", cancelledCount)
        put("observedFrameChangeCount", observedFrameChangeCount)
        if (pressDurationMedianMs != null) put("pressDurationMedianMs", pressDurationMedianMs) else put("pressDurationMedianMs", JsonNull)
        if (pressDurationP95Ms != null) put("pressDurationP95Ms", pressDurationP95Ms) else put("pressDurationP95Ms", JsonNull)
        if (upToFrameChangeMedianMs != null) put("upToFrameChangeMedianMs", upToFrameChangeMedianMs) else put("upToFrameChangeMedianMs", JsonNull)
        if (upToFrameChangeP95Ms != null) put("upToFrameChangeP95Ms", upToFrameChangeP95Ms) else put("upToFrameChangeP95Ms", JsonNull)
        if (latestRenderFps != null) put("latestRenderFps", latestRenderFps) else put("latestRenderFps", JsonNull)
        if (latestCaptureFps != null) put("latestCaptureFps", latestCaptureFps) else put("latestCaptureFps", JsonNull)
        put("byConnectionMode", buildJsonObject { byConnectionMode.forEach { (k, v) -> put(k.name, v) } })
        put("byFocusState", buildJsonObject { byFocusState.forEach { (k, v) -> put(k.name, v) } })
    }
}

/**
 * Thread-safe bounded ring-buffer collecting Android tap timing & frame-response telemetry.
 * Non-intrusive: observes down/move/up/cancel + frame arrival timestamps without altering input.
 */
class TapTelemetryCollector(
    private val capacity: Int = 256,
    private val frameCorrelationWindowMs: Long = 2000L,
    private val config: TapTimingConfig = TapTimingConfig(),
) {
    init {
        require(capacity > 0) { "Telemetry ring buffer capacity must be positive" }
    }

    private data class ActivePress(
        val displayId: Int,
        val contact: Int,
        val downTimeMs: Long,
        val startX: Int,
        val startY: Int,
        var maxMovePx: Double,
        val connectionMode: TapConnectionMode,
        val focusState: TapFocusState,
        val timingMode: TapTimingMode,
    )

    private data class AwaitingFrameChange(
        val sampleId: Long,
        val displayId: Int,
        val upTimeMs: Long,
    )

    private val lock = Any()
    private val samples = ArrayDeque<TapTelemetrySample>(capacity)
    private val activePresses = LinkedHashMap<Pair<Int, Int>, ActivePress>()
    private val awaitingByDisplay = LinkedHashMap<Int, AwaitingFrameChange>()
    private val recentFrameIntervalsMs = ArrayDeque<Long>(32)
    private var nextSampleId = 1L
    private var lastFrameDisplayId: Int = -1
    private var lastFrameAtMs: Long = 0L
    private var latestCaptureFps: Double? = null
    private var latestRenderFps: Double? = null

    /** In-memory only experiment mode; never persisted as a permanent user setting. */
    @Volatile var activeTimingMode: TapTimingMode = TapTimingPolicy.DEFAULT_MODE
        private set

    fun setExperimentMode(mode: TapTimingMode) {
        activeTimingMode = mode
    }

    fun reset() = synchronized(lock) {
        samples.clear()
        activePresses.clear()
        awaitingByDisplay.clear()
        recentFrameIntervalsMs.clear()
        lastFrameDisplayId = -1
        lastFrameAtMs = 0L
        latestCaptureFps = null
        latestRenderFps = null
    }

    /** Directly record a pre-measured sample (useful for deterministic tests and offline benchmarks). */
    fun recordSample(
        displayId: Int,
        contact: Int,
        connectionMode: TapConnectionMode,
        focusState: TapFocusState,
        timingMode: TapTimingMode,
        gestureKind: TapGestureKind,
        pressDownToUpMs: Long,
        pressUpToFrameChangeMs: Long?,
        renderFps: Double?,
        captureFps: Double?,
        recordedAtMs: Long,
    ): TapTelemetrySample = synchronized(lock) {
        val sample = TapTelemetrySample(
            sampleId = nextSampleId++,
            recordedAtMs = recordedAtMs,
            displayId = displayId,
            contact = contact,
            connectionMode = connectionMode,
            focusState = focusState,
            timingMode = timingMode,
            gestureKind = gestureKind,
            pressDownToUpMs = pressDownToUpMs.coerceAtLeast(0L),
            pressUpToFrameChangeMs = pressUpToFrameChangeMs?.coerceAtLeast(0L),
            renderFps = renderFps?.takeIf { it.isFinite() && it > 0.0 },
            captureFps = captureFps?.takeIf { it.isFinite() && it > 0.0 },
        )
        if (sample.renderFps != null) latestRenderFps = sample.renderFps
        if (sample.captureFps != null) latestCaptureFps = sample.captureFps
        appendSampleLocked(sample)
        sample
    }

    /** Hook for Maa Android touch methods: 6 = DOWN, 7 = MOVE, 8 = UP. */
    fun onTouchEvent(
        displayId: Int,
        contact: Int,
        method: Int,
        x: Int,
        y: Int,
        nowMs: Long,
        connectionMode: TapConnectionMode,
        focusState: TapFocusState,
        timingMode: TapTimingMode = activeTimingMode,
    ) = synchronized(lock) {
        val key = displayId to contact
        when (method) {
            6 -> {
                activePresses[key] = ActivePress(
                    displayId = displayId,
                    contact = contact,
                    downTimeMs = nowMs,
                    startX = x,
                    startY = y,
                    maxMovePx = 0.0,
                    connectionMode = connectionMode,
                    focusState = focusState,
                    timingMode = timingMode,
                )
            }
            7 -> {
                activePresses[key]?.let { press ->
                    val dist = TapTimingPolicy.distancePx(press.startX, press.startY, x, y)
                    if (dist > press.maxMovePx) press.maxMovePx = dist
                }
            }
            8 -> {
                val press = activePresses.remove(key) ?: return@synchronized
                val dist = TapTimingPolicy.distancePx(press.startX, press.startY, x, y)
                if (dist > press.maxMovePx) press.maxMovePx = dist
                val durationMs = (nowMs - press.downTimeMs).coerceAtLeast(0L)
                val kind = TapTimingPolicy.classifyGesture(durationMs, press.maxMovePx, cancelled = false, config = config)
                val sample = TapTelemetrySample(
                    sampleId = nextSampleId++,
                    recordedAtMs = nowMs,
                    displayId = displayId,
                    contact = contact,
                    connectionMode = press.connectionMode,
                    focusState = press.focusState,
                    timingMode = press.timingMode,
                    gestureKind = kind,
                    pressDownToUpMs = durationMs,
                    pressUpToFrameChangeMs = null,
                    renderFps = latestRenderFps,
                    captureFps = latestCaptureFps,
                )
                appendSampleLocked(sample)
                awaitingByDisplay[displayId] = AwaitingFrameChange(sample.sampleId, displayId, nowMs)
            }
        }
    }

    /** Hook when active touches on [displayId] are cancelled (e.g. drift, resize, stop). */
    fun onTouchesCancelled(displayId: Int, nowMs: Long) = synchronized(lock) {
        awaitingByDisplay.remove(displayId)
        val iter = activePresses.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next()
            if (entry.key.first == displayId) {
                val press = entry.value
                iter.remove()
                val durationMs = (nowMs - press.downTimeMs).coerceAtLeast(0L)
                val sample = TapTelemetrySample(
                    sampleId = nextSampleId++,
                    recordedAtMs = nowMs,
                    displayId = displayId,
                    contact = press.contact,
                    connectionMode = press.connectionMode,
                    focusState = press.focusState,
                    timingMode = press.timingMode,
                    gestureKind = TapGestureKind.CANCEL,
                    pressDownToUpMs = durationMs,
                    pressUpToFrameChangeMs = null,
                    renderFps = latestRenderFps,
                    captureFps = latestCaptureFps,
                )
                appendSampleLocked(sample)
            }
        }
    }

    /**
     * Hook on each captured frame. Updates rolling capture FPS (and optional render FPS)
     * and attributes press-up -> frame-change latency to the latest completed tap on [displayId].
     */
    fun onFrameObserved(
        displayId: Int,
        frameChanged: Boolean,
        nowMs: Long,
        renderFps: Double? = null,
    ) = synchronized(lock) {
        if (renderFps != null && renderFps.isFinite() && renderFps > 0.0) {
            latestRenderFps = renderFps
        }
        if (frameChanged) {
            if (lastFrameDisplayId == displayId && lastFrameAtMs > 0L && nowMs > lastFrameAtMs) {
                val delta = nowMs - lastFrameAtMs
                if (delta in 1L..2000L) {
                    if (recentFrameIntervalsMs.size == 32) recentFrameIntervalsMs.removeFirst()
                    recentFrameIntervalsMs.addLast(delta)
                    val avgInterval = recentFrameIntervalsMs.average()
                    if (avgInterval > 0.0) {
                        latestCaptureFps = 1000.0 / avgInterval
                    }
                }
            } else if (lastFrameDisplayId != displayId) {
                recentFrameIntervalsMs.clear()
                latestCaptureFps = null
            }
            lastFrameDisplayId = displayId
            lastFrameAtMs = nowMs

            val waiting = awaitingByDisplay[displayId]
            if (waiting != null) {
                val latency = nowMs - waiting.upTimeMs
                if (latency in 0L..frameCorrelationWindowMs) {
                    updateFrameLatencyLocked(waiting.sampleId, latency)
                    awaitingByDisplay.remove(displayId)
                } else if (latency > frameCorrelationWindowMs) {
                    awaitingByDisplay.remove(displayId)
                }
            }
        }
    }

    fun currentCaptureFps(): Double? = synchronized(lock) { latestCaptureFps }
    fun currentRenderFps(): Double? = synchronized(lock) { latestRenderFps }

    fun recentSamples(limit: Int = capacity): List<TapTelemetrySample> = synchronized(lock) {
        val list = samples.toList()
        if (limit >= list.size) list else list.takeLast(limit.coerceAtLeast(0))
    }

    fun summary(): TapTelemetrySummary = synchronized(lock) {
        val all = samples.toList()
        val pressDurations = all.filter { it.gestureKind != TapGestureKind.CANCEL }
            .map { it.pressDownToUpMs }
            .sorted()
        val frameLatencies = all.mapNotNull { it.pressUpToFrameChangeMs }.sorted()
        val byConn = LinkedHashMap<TapConnectionMode, Int>()
        val byFocus = LinkedHashMap<TapFocusState, Int>()
        var shortTaps = 0
        var nonShortTaps = 0
        var cancelled = 0
        for (s in all) {
            byConn[s.connectionMode] = (byConn[s.connectionMode] ?: 0) + 1
            byFocus[s.focusState] = (byFocus[s.focusState] ?: 0) + 1
            when (s.gestureKind) {
                TapGestureKind.SHORT_TAP -> shortTaps++
                TapGestureKind.CANCEL -> cancelled++
                else -> nonShortTaps++
            }
        }
        TapTelemetrySummary(
            activeTimingMode = activeTimingMode,
            capacity = capacity,
            sampleCount = all.size,
            shortTapCount = shortTaps,
            nonShortTapCount = nonShortTaps,
            cancelledCount = cancelled,
            observedFrameChangeCount = frameLatencies.size,
            pressDurationMedianMs = percentile(pressDurations, 0.50),
            pressDurationP95Ms = percentile(pressDurations, 0.95),
            upToFrameChangeMedianMs = percentile(frameLatencies, 0.50),
            upToFrameChangeP95Ms = percentile(frameLatencies, 0.95),
            latestRenderFps = latestRenderFps,
            latestCaptureFps = latestCaptureFps,
            byConnectionMode = byConn,
            byFocusState = byFocus,
        )
    }

    private fun appendSampleLocked(sample: TapTelemetrySample) {
        if (samples.size >= capacity) {
            samples.removeFirst()
        }
        samples.addLast(sample)
    }

    private fun updateFrameLatencyLocked(sampleId: Long, latencyMs: Long) {
        val updated = ArrayList<TapTelemetrySample>(samples.size)
        for (item in samples) {
            if (item.sampleId == sampleId) {
                updated.add(
                    item.copy(
                        pressUpToFrameChangeMs = latencyMs,
                        captureFps = item.captureFps ?: latestCaptureFps,
                        renderFps = item.renderFps ?: latestRenderFps,
                    ),
                )
            } else {
                updated.add(item)
            }
        }
        samples.clear()
        samples.addAll(updated)
    }

    companion object {
        internal fun percentile(sorted: List<Long>, p: Double): Long? {
            if (sorted.isEmpty()) return null
            if (sorted.size == 1) return sorted[0]
            val rank = ceil(p * sorted.size).toInt().coerceIn(1, sorted.size)
            return sorted[rank - 1]
        }
    }
}

/** Process-global M2 tap telemetry collector; default timing mode is strictly BASELINE. */
object TapRuntimeTelemetry {
    val collector = TapTelemetryCollector()
}
