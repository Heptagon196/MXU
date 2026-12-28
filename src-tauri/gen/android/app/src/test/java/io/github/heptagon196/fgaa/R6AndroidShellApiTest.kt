package io.github.heptagon196.fgaa

import java.util.TimeZone
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.*
import org.junit.Test

class R6AndroidShellApiTest {

    // -------------------------------------------------------------------------
    // API-01: FreshFrameMetadata JSON & CaptureCounterSnapshot
    // -------------------------------------------------------------------------

    @Test
    fun freshFrameMetadataSerializesSuccessAndFailureContracts() {
        val okJson = Json.parseToJsonElement(
            FreshFrameMetadata(
                ok = true,
                frameSequence = 1234L,
                capturedAtMs = 1735298000123L,
                ageMs = 12L,
                displayId = 0,
                captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                changed = true,
            ).toJsonString(),
        ).jsonObject

        assertTrue(okJson["ok"]!!.jsonPrimitive.boolean)
        assertEquals(1234L, okJson["frameSequence"]!!.jsonPrimitive.long)
        assertEquals(1735298000123L, okJson["capturedAtMs"]!!.jsonPrimitive.long)
        assertEquals(12L, okJson["ageMs"]!!.jsonPrimitive.long)
        assertEquals(0, okJson["displayId"]!!.jsonPrimitive.int)
        assertEquals("local_shizuku", okJson["captureBackend"]!!.jsonPrimitive.content)
        assertTrue(okJson["changed"]!!.jsonPrimitive.boolean)

        val errJson = Json.parseToJsonElement(
            FreshFrameMetadata(ok = false, error = "no_active_capture").toJsonString(),
        ).jsonObject
        assertFalse(errJson["ok"]!!.jsonPrimitive.boolean)
        assertEquals("no_active_capture", errJson["error"]!!.jsonPrimitive.content)
    }

    @Test
    fun battleFrameRequestsSnapshotAggregatesCountersAccurately() {
        val req = BattleFrameRequests(session = 7)
        req.recordDirectRead(changed = true)
        req.recordDirectRead(changed = false)
        req.onPull()
        req.onStaticMirror()
        req.onStatusOnly()
        req.onStatusOnly()

        val snap = req.snapshot()
        assertEquals(2L, snap.batchReads)
        assertEquals(2L, snap.batchPulls)
        assertEquals(2L, snap.batchStaticHits)
        assertEquals(2L, snap.batchStatusOnly)

        val sum = snap + CaptureCounterSnapshot(batchReads = 10, batchPulls = 8, batchStaticHits = 2, batchStatusOnly = 20)
        assertEquals(12L, sum.batchReads)
        assertEquals(10L, sum.batchPulls)
        assertEquals(4L, sum.batchStaticHits)
        assertEquals(22L, sum.batchStatusOnly)
    }

    // -------------------------------------------------------------------------
    // API-02: FgaaLogRingBuffer redaction, truncation, and 50-line ring cap
    // -------------------------------------------------------------------------

    @Test
    fun logRingBufferRedactsSecretsPathsEmailsIpsAndCapsAt50LinesAnd256Chars() {
        FgaaLogRingBuffer.clear()
        val utc = TimeZone.getTimeZone("UTC")
        val line = FgaaLogRingBuffer.append(
            level = 'W',
            message = "Auth Bearer secret-abc123 token=xyz999 path=/data/user/0/io.github.heptagon196.fgaa/files/cfg.json win=C:\\Users\\alice\\secret.txt mail=master@chaldea.org ip=192.168.1.42 friend_name=Ritsuka",
            wallTimeMs = 1735298000000L, // 11:13:20 UTC
            timeZone = utc,
        )

        assertTrue(line.startsWith("11:13:20 W FGAA: "))
        assertFalse(line.contains("secret-abc123"))
        assertFalse(line.contains("xyz999"))
        assertFalse(line.contains("/data/user/0"))
        assertFalse(line.contains("C:\\Users\\alice"))
        assertFalse(line.contains("master@chaldea.org"))
        assertFalse(line.contains("192.168.1.42"))
        assertFalse(line.contains("Ritsuka"))
        assertTrue(line.contains("[REDACTED]"))
        assertTrue(line.contains("[REDACTED_PATH]"))
        assertTrue(line.contains("[REDACTED_EMAIL]"))
        assertTrue(line.contains("[REDACTED_IP]"))

        // Truncation at 256 chars
        val longLine = FgaaLogRingBuffer.append('I', "A".repeat(400), wallTimeMs = 1735298001000L, timeZone = utc)
        assertEquals(FgaaLogRingBuffer.MAX_LINE_LENGTH, longLine.length)
        assertTrue(longLine.endsWith("..."))

        // 50-line cap evicts oldest entries
        FgaaLogRingBuffer.clear()
        repeat(65) { idx ->
            FgaaLogRingBuffer.append('I', "msg-$idx", wallTimeMs = 1735298000000L + idx * 1000L, timeZone = utc)
        }
        val tail = FgaaLogRingBuffer.tail()
        assertEquals(50, tail.size)
        assertTrue(tail.first().endsWith("FGAA: msg-15"))
        assertTrue(tail.last().endsWith("FGAA: msg-64"))
        FgaaLogRingBuffer.clear()
    }

    // -------------------------------------------------------------------------
    // API-02: AndroidRuntimeDiagnostics /proc parser, RSS, and thread grouping
    // -------------------------------------------------------------------------

    private fun fakeProcStatLine(pid: Int, comm: String, utime: Long, stime: Long): String {
        // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime ...
        return "$pid ($comm) R 1 1 1 0 -1 4194304 100 0 0 0 $utime $stime 0 0 20 0 1 0 100"
    }

    @Test
    fun parsesProcStatWithSpacesAndParenthesesInCommAndComputesRssMiB() {
        val sample = AndroidRuntimeDiagnostics.parseProcStat(
            fakeProcStatLine(4321, "Binder:4321 (pool 1)", utime = 394140L, stime = 48790L),
        )
        assertNotNull(sample)
        assertEquals(4321, sample!!.pid)
        assertEquals("Binder:4321 (pool 1)", sample.comm)
        assertEquals(394140L, sample.utimeTicks)
        assertEquals(48790L, sample.stimeTicks)

        // 206080 pages * 4096 bytes / 1048576 = 805.0 MiB
        val rss = AndroidRuntimeDiagnostics.parseProcStatmRssMiB("300000 206080 50000 10 0 80000 0", pageSizeBytes = 4096L)
        assertNotNull(rss)
        assertEquals(805.0, rss!!, 0.01)
    }

    @Test
    fun groupsThreadsComputesWindowDeltaAcrossCallsAndMatchesApi02Schema() {
        val tracker = RuntimeThreadDeltaTracker(topLimit = 10)
        val selfStat1 = fakeProcStatLine(1000, "fgaa", utime = 10000L, stime = 2000L)
        val threads1 = buildList {
            add(fakeProcStatLine(1001, "Thread-50", utime = 90000L, stime = 5000L))
            repeat(6) { idx ->
                add(fakeProcStatLine(1010 + idx, "Thread-23", utime = 40000L, stime = 50L))
            }
            repeat(12) { idx ->
                add(fakeProcStatLine(1100 + idx, "Idle-$idx", utime = 10L + idx, stime = 1L))
            }
        }

        // First call: windowDeltaSecs must be 0.0 for all threads
        val snap1 = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 8240L,
            procSelfStat = selfStat1,
            procSelfStatm = "300000 206080 0 0 0 0 0",
            threadStatLines = threads1,
            clkTck = 100L,
            pageSizeBytes = 4096L,
            debugMemory = RuntimeMemorySnapshot(
                pssTotal = 601.0,
                nativeHeapPss = 419.9,
                dalvikHeapPss = 34.5,
                graphicsPss = 15.7,
                swapPss = 0.08,
            ),
            capture = RuntimeCaptureSnapshot(
                captureBackend = "local_shizuku",
                surfaceDirect = true,
                captureWidth = 1600,
                captureHeight = 720,
                displayWidth = 2400,
                displayHeight = 1080,
                captureCounters = CaptureCounterSnapshot(8920, 8845, 75, 18240),
            ),
            recentLogTail = listOf("19:07:21 I FGAA: LocalShizukuCapture active"),
            tracker = tracker,
        )
        val json1 = snap1.toJson()
        assertEquals(8240L, json1["processUptimeSecs"]!!.jsonPrimitive.long)
        assertEquals("local_shizuku", json1["captureBackend"]!!.jsonPrimitive.content)
        assertTrue(json1["surfaceDirect"]!!.jsonPrimitive.boolean)
        assertEquals(1600, json1["captureSize"]!!.jsonObject["width"]!!.jsonPrimitive.int)
        assertEquals(2400, json1["displaySize"]!!.jsonObject["width"]!!.jsonPrimitive.int)
        assertEquals(8920L, json1["captureCounters"]!!.jsonObject["batchReads"]!!.jsonPrimitive.long)
        assertEquals(805.0, json1["memoryMiB"]!!.jsonObject["rssTotal"]!!.jsonPrimitive.double, 0.01)
        assertEquals(601.0, json1["memoryMiB"]!!.jsonObject["pssTotal"]!!.jsonPrimitive.double, 0.01)
        assertEquals(100.0, json1["cpu"]!!.jsonObject["processUserSecs"]!!.jsonPrimitive.double, 0.01)
        assertEquals(20.0, json1["cpu"]!!.jsonObject["processSysSecs"]!!.jsonPrimitive.double, 0.01)
        val top1 = json1["cpu"]!!.jsonObject["topThreads"]!!.jsonArray
        assertEquals(10, top1.size) // capped at top 10
        assertTrue(top1.all { it.jsonObject["windowDeltaSecs"]!!.jsonPrimitive.double == 0.0 })

        // Second call: Thread-23 workers burn +1980 ticks total (19.8s), Thread-50 burns +970 ticks (9.7s)
        val threads2 = buildList {
            add(fakeProcStatLine(1001, "Thread-50", utime = 90920L, stime = 5050L)) // +970 ticks = 9.7s
            repeat(6) { idx ->
                add(fakeProcStatLine(1010 + idx, "Thread-23", utime = 40320L, stime = 60L)) // +330 each * 6 = 1980 = 19.8s
            }
            repeat(12) { idx ->
                add(fakeProcStatLine(1100 + idx, "Idle-$idx", utime = 10L + idx, stime = 1L))
            }
        }
        val json2 = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298010000L,
            processUptimeSecs = 8250L,
            procSelfStat = selfStat1,
            procSelfStatm = "300000 206080 0 0 0 0 0",
            threadStatLines = threads2,
            clkTck = 100L,
            pageSizeBytes = 4096L,
            tracker = tracker,
        ).toJson()

        val top2 = json2["cpu"]!!.jsonObject["topThreads"]!!.jsonArray
        assertEquals(10, top2.size)
        val first = top2[0].jsonObject
        assertEquals("Thread-23", first["name"]!!.jsonPrimitive.content)
        assertEquals(6, first["count"]!!.jsonPrimitive.int)
        assertEquals(19.8, first["windowDeltaSecs"]!!.jsonPrimitive.double, 0.01)

        val second = top2[1].jsonObject
        assertEquals("Thread-50", second["name"]!!.jsonPrimitive.content)
        assertNull(second["count"]) // single-thread omits count
        assertEquals(9.7, second["windowDeltaSecs"]!!.jsonPrimitive.double, 0.01)
    }

    // -------------------------------------------------------------------------
    // API-06: ScreensaverRuntime.setEnabledDirectInternal & DeviceHealth & SkipStory guard
    // -------------------------------------------------------------------------

    private class FakeAdapter : ScreensaverWindowAdapter {
        var brightness = 0.7f
        var keepScreenOn = false
        var overlayVisible = false
        override fun captureWindowState() = WindowVisualState(brightness, keepScreenOn)
        override fun applyScreensaverWindow(dimBrightness: Float, keepScreenOn: Boolean) {
            brightness = dimBrightness
            this.keepScreenOn = keepScreenOn
        }
        override fun restoreWindowState(state: WindowVisualState) {
            brightness = state.screenBrightness
            keepScreenOn = state.keepScreenOn
        }
        override fun setBlackOverlayVisible(visible: Boolean) { overlayVisible = visible }
        override fun requestImmediatePreviewRefresh() {}
    }

    @Test
    fun screensaverSetEnabledDirectEnforcesBlockersAndIdempotentDisable() {
        val controller = ScreensaverController(dimBrightness = 0.01f)
        val adapter = FakeAdapter()
        var mainSyncCalls = 0
        val runSync: (() -> Unit) -> Unit = { block ->
            mainSyncCalls++
            block()
        }

        // Virtual display inactive -> VIRTUAL_DISPLAY_NOT_ACTIVE
        val noVirtual = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = true,
            virtualDisplayRunning = false,
            mainActivityVisible = true,
            hasActiveFault = false,
            displayId = null,
            adapterProvider = { adapter },
            runOnMainSync = runSync,
        )
        assertFalse(noVirtual.ok)
        assertEquals("VIRTUAL_DISPLAY_NOT_ACTIVE", noVirtual.code)
        assertFalse(noVirtual.screensaverActive)
        assertEquals(0, mainSyncCalls)

        // Active fault -> ACTIVE_FAULT
        val faulted = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = true,
            virtualDisplayRunning = true,
            mainActivityVisible = true,
            hasActiveFault = true,
            displayId = 2,
            adapterProvider = { adapter },
            runOnMainSync = runSync,
        )
        assertFalse(faulted.ok)
        assertEquals("ACTIVE_FAULT", faulted.code)

        // Activity not visible -> MAIN_ACTIVITY_NOT_VISIBLE
        val hidden = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = true,
            virtualDisplayRunning = true,
            mainActivityVisible = false,
            hasActiveFault = false,
            displayId = 2,
            adapterProvider = { adapter },
            runOnMainSync = runSync,
        )
        assertFalse(hidden.ok)
        assertEquals("MAIN_ACTIVITY_NOT_VISIBLE", hidden.code)

        // Eligible -> activates cleanly
        val enabled = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = true,
            virtualDisplayRunning = true,
            mainActivityVisible = true,
            hasActiveFault = false,
            displayId = 2,
            adapterProvider = { adapter },
            runOnMainSync = runSync,
        )
        assertTrue(enabled.ok)
        assertTrue(enabled.enabled)
        assertTrue(enabled.screensaverActive)
        assertEquals(2, enabled.displayId)
        assertTrue(adapter.overlayVisible)
        assertEquals(1, mainSyncCalls)

        // Disable when active -> restores cleanly
        val disabled = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = false,
            virtualDisplayRunning = true,
            mainActivityVisible = true,
            hasActiveFault = false,
            displayId = 2,
            adapterProvider = { adapter },
            runOnMainSync = runSync,
        )
        assertTrue(disabled.ok)
        assertFalse(disabled.enabled)
        assertFalse(disabled.screensaverActive)
        assertEquals(ScreensaverExitReason.USER_WAKE.name, disabled.lastExitReason)
        assertFalse(adapter.overlayVisible)
        assertEquals(2, mainSyncCalls)

        // Idempotent disable when already inactive (even without virtual display)
        val idempotent = ScreensaverRuntime.setEnabledDirectInternal(
            controller = controller,
            enabled = false,
            virtualDisplayRunning = false,
            mainActivityVisible = false,
            hasActiveFault = false,
            displayId = null,
            adapterProvider = { null },
            runOnMainSync = runSync,
        )
        assertTrue(idempotent.ok)
        assertFalse(idempotent.screensaverActive)
        assertEquals(2, mainSyncCalls) // no main thread dispatch needed
    }

    @Test
    fun deviceHealthSnapshotIncludesScreensaverActiveAndParseRunParametersDetectsSkipStory() {
        val healthJson = Json.parseToJsonElement(
            AndroidDeviceHealthSnapshot(
                ok = true,
                transportKind = "virtual_shizuku",
                displayId = 2,
                screensaverActive = true,
            ).toJsonString(),
        ).jsonObject
        assertTrue(healthJson["screensaverActive"]!!.jsonPrimitive.boolean)

        val detect = NativeTaskEventAdapter.parseRunParameters("""{"mode":"Detect"}""", "FGAA_Detect", "FGAA_RUN")
        assertTrue(detect.isDetection)
        assertFalse(detect.isSkipStory)

        val skipStory = NativeTaskEventAdapter.parseRunParameters("""{"mode":"SkipStory"}""", "FGAA_SkipStory", "FGAA_RUN")
        assertFalse(skipStory.isDetection)
        assertTrue(skipStory.isSkipStory)

        val battle = NativeTaskEventAdapter.parseRunParameters("""{"mode":"Battle"}""", "FGAA_Battle", "FGAA_RUN")
        assertFalse(battle.isDetection)
        assertFalse(battle.isSkipStory)
    }
}
