package io.github.heptagon196.fgaa

import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.*
import org.junit.Test

class TapTelemetryCollectorTest {
    @Test
    fun tracksPressDurationFrameChangeLatencyAndDistinctRenderVsCaptureFps() {
        val collector = TapTelemetryCollector(capacity = 16)
        assertEquals(TapTimingMode.BASELINE, collector.activeTimingMode)

        // Observe capture frames at ~20fps (50ms intervals) and render FPS at 60fps.
        collector.onFrameObserved(displayId = 15, frameChanged = true, nowMs = 1000L, renderFps = 60.0)
        collector.onFrameObserved(displayId = 15, frameChanged = true, nowMs = 1050L, renderFps = 60.0)

        // Short tap: down at 1100ms, up at 1210ms (110ms press).
        collector.onTouchEvent(15, 0, 6, 300, 400, 1100L, TapConnectionMode.VIRTUAL_CONFIRMED, TapFocusState.CONFIRMED_FOCUSED)
        collector.onTouchEvent(15, 0, 8, 302, 401, 1210L, TapConnectionMode.VIRTUAL_CONFIRMED, TapFocusState.CONFIRMED_FOCUSED)

        // Static unchanged frame at 1230ms must NOT count as frame change.
        collector.onFrameObserved(displayId = 15, frameChanged = false, nowMs = 1230L)
        assertNull(collector.recentSamples().single().pressUpToFrameChangeMs)

        // Changed frame at 1275ms -> press-up to frame-change latency is 65ms.
        collector.onFrameObserved(displayId = 15, frameChanged = true, nowMs = 1275L, renderFps = 60.0)
        val sample = collector.recentSamples().single()
        assertEquals(TapGestureKind.SHORT_TAP, sample.gestureKind)
        assertEquals(110L, sample.pressDownToUpMs)
        assertEquals(65L, sample.pressUpToFrameChangeMs)
        assertEquals(60.0, sample.renderFps!!, 0.01)
        assertNotNull(sample.captureFps)
        assertTrue(sample.captureFps!! < 30.0) // capture FPS clearly distinct from 60fps render FPS
    }

    @Test
    fun enforcesBoundedRingBufferAndComputesMedianAndP95Stats() {
        val collector = TapTelemetryCollector(capacity = 5)
        // Record 7 samples so the oldest 2 are evicted; remaining press durations: 100, 120, 140, 160, 200
        val durations = listOf(50L, 60L, 100L, 120L, 140L, 160L, 200L)
        val latencies = listOf(10L, 20L, 30L, 40L, 50L, 60L, 90L)
        durations.forEachIndexed { idx, pressMs ->
            collector.recordSample(
                displayId = 10,
                contact = 0,
                connectionMode = if (idx % 2 == 0) TapConnectionMode.VIRTUAL_COMPATIBLE else TapConnectionMode.NORMAL,
                focusState = TapFocusState.COMPATIBLE,
                timingMode = TapTimingMode.BASELINE,
                gestureKind = if (idx == 6) TapGestureKind.LONG_PRESS else TapGestureKind.SHORT_TAP,
                pressDownToUpMs = pressMs,
                pressUpToFrameChangeMs = latencies[idx],
                renderFps = 30.0,
                captureFps = 10.0,
                recordedAtMs = 1000L + idx * 100L,
            )
        }

        val summary = collector.summary()
        assertEquals(5, summary.sampleCount)
        assertEquals(4, summary.shortTapCount)
        assertEquals(1, summary.nonShortTapCount)
        assertEquals(0, summary.cancelledCount)
        assertEquals(5, summary.observedFrameChangeCount)
        assertEquals(140L, summary.pressDurationMedianMs)
        assertEquals(200L, summary.pressDurationP95Ms)
        assertEquals(50L, summary.upToFrameChangeMedianMs)
        assertEquals(90L, summary.upToFrameChangeP95Ms)

        val json = summary.toJson()
        assertEquals("BASELINE", json["activeTimingMode"]?.jsonPrimitive?.content)
        assertEquals(5, json["sampleCount"]?.jsonPrimitive?.int)
        assertEquals(140L, json["pressDurationMedianMs"]?.jsonPrimitive?.long)
        assertEquals(200L, json["pressDurationP95Ms"]?.jsonPrimitive?.long)
    }

    @Test
    fun recordsCancelledTouchesAndSupportsOptInModeSwitchAndReset() {
        val collector = TapTelemetryCollector(capacity = 16)
        collector.setExperimentMode(TapTimingMode.FOCUS_REACQUIRE_EXTEND)
        collector.onTouchEvent(22, 0, 6, 100, 100, 2000L, TapConnectionMode.VIRTUAL_COMPATIBLE, TapFocusState.COMPATIBLE)
        collector.onTouchesCancelled(22, 2045L)

        val summary = collector.summary()
        assertEquals(TapTimingMode.FOCUS_REACQUIRE_EXTEND, summary.activeTimingMode)
        assertEquals(1, summary.sampleCount)
        assertEquals(1, summary.cancelledCount)
        assertNull(summary.pressDurationMedianMs) // Cancelled touches excluded from completed press stats
        assertEquals(TapGestureKind.CANCEL, collector.recentSamples().single().gestureKind)

        collector.reset()
        assertEquals(0, collector.summary().sampleCount)
    }
}
