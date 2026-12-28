package io.github.heptagon196.fgaa

import java.io.BufferedReader
import java.io.StringReader
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class R7AndroidOptimizationTest {

    // -------------------------------------------------------------------------
    // P0-3: Mirror VirtualDisplay refresh-rate cap & idle surface detach
    // -------------------------------------------------------------------------

    @Test
    fun mirrorRefreshRateCapApplies12HzOnlyOnApi34Plus() {
        assertEquals(0f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(33), 0.001f)
        assertEquals(12f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(34), 0.001f)
        assertEquals(12f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(35), 0.001f)
        assertEquals(12f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(36), 0.001f)
        assertEquals(3_000L, MirrorVirtualDisplayPolicy.DEFAULT_IDLE_DETACH_GRACE_MS)
        assertEquals(600L, MirrorVirtualDisplayPolicy.REATTACH_FRAME_WAIT_MS)
    }

    @Test
    fun idleSurfaceControllerDetachesAfterGraceAndReattachesImmediatelyOnDemand() {
        var nowMs = 1_000L
        var busy = false
        var scheduledDelay = -1L
        var pendingTask: Runnable? = null
        var detachCalls = 0
        var reattachCalls = 0
        val reattachWaitFlags = mutableListOf<Boolean>()

        val controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { nowMs },
            isBusy = { busy },
            scheduleCheck = { delayMs, action ->
                scheduledDelay = delayMs
                pendingTask = action
            },
            cancelCheck = { action ->
                if (pendingTask === action) pendingTask = null
            },
            onDetach = {
                detachCalls++
                true
            },
            onReattach = { waitForFresh ->
                reattachCalls++
                reattachWaitFlags.add(waitForFresh)
                true
            },
        )

        // Activate: must NOT detach before first frame is published.
        controller.activate(nowMs)
        assertFalse(controller.isDetached)
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs + 10_000L))
        assertEquals(0, detachCalls)

        // First frame published -> schedules 3_000 ms grace check.
        controller.onFirstFramePublished(nowMs)
        assertTrue(controller.hasPendingCheck)
        assertEquals(3_000L, scheduledDelay)

        // Rapid back-to-back screenshots within 3s keep surface attached with 0 detach churn.
        nowMs = 2_500L
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = nowMs))
        assertEquals(0, detachCalls)
        assertEquals(0, reattachCalls)
        assertEquals(3_000L, scheduledDelay)

        nowMs = 4_000L // only 1.5s since last demand -> must NOT detach yet
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertEquals(0, detachCalls)
        assertEquals(1_500L, scheduledDelay)

        // Idle for full 3s since last demand (2_500 + 3_000 = 5_500) -> detaches Surface!
        nowMs = 5_500L
        pendingTask!!.run()
        assertTrue(controller.isDetached)
        assertEquals(1, detachCalls)
        assertEquals(0, reattachCalls)

        // Demand arrives while detached -> reattaches immediately with fresh-frame wait!
        nowMs = 9_000L
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = nowMs))
        assertFalse(controller.isDetached)
        assertEquals(1, reattachCalls)
        assertEquals(listOf(true), reattachWaitFlags)
        assertTrue(controller.hasPendingCheck)
        assertEquals(3_000L, scheduledDelay)

        // Battle starts while attached -> cancels pending detach and stays attached indefinitely.
        busy = true
        nowMs = 10_000L
        controller.onConsumerStateChanged(nowMs)
        assertFalse(controller.hasPendingCheck)
        nowMs = 60_000L
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertFalse(controller.isDetached)
        assertEquals(1, detachCalls)

        // Battle ends -> starts fresh 3s grace period from end time (60_000 -> 63_000).
        busy = false
        controller.onConsumerStateChanged(nowMs)
        assertTrue(controller.hasPendingCheck)
        assertEquals(3_000L, scheduledDelay)
        nowMs = 62_999L
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertFalse(controller.isDetached)
        nowMs = 63_000L
        assertTrue(controller.evaluateIdleDetachIfDue(nowMs))
        assertTrue(controller.isDetached)
        assertEquals(2, detachCalls)

        // Battle starts while detached -> onConsumerStateChanged reattaches immediately!
        busy = true
        nowMs = 70_000L
        controller.onConsumerStateChanged(nowMs)
        assertFalse(controller.isDetached)
        assertEquals(2, reattachCalls)
        assertEquals(listOf(true, false), reattachWaitFlags)

        // Resize resets detached & firstFrameReady until post-resize frame 1 arrives.
        busy = false
        controller.onResized(71_000L)
        assertFalse(controller.isDetached)
        assertFalse(controller.evaluateIdleDetachIfDue(90_000L))
        assertEquals(2, detachCalls)

        controller.stop()
        assertFalse(controller.isDetached)
    }

    @Test
    fun idleSurfaceControllerDisablesDetachGracefullyWhenOemRejectsSetSurface() {
        var nowMs = 0L
        var detachAttempts = 0
        val controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { nowMs },
            isBusy = { false },
            onDetach = {
                detachAttempts++
                false // simulates OEM SecurityException/IllegalStateException caught in service
            },
            onReattach = { true },
        )

        controller.activate(0L)
        controller.onFirstFramePublished(0L)
        nowMs = 5_000L
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertFalse(controller.isDetached)
        assertFalse(controller.isDetachSupported)
        assertEquals(1, detachAttempts)

        // Subsequent idle checks never retry detach once marked unsupported.
        nowMs = 20_000L
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertEquals(1, detachAttempts)
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = nowMs))
    }

    @Test
    fun idleSurfaceControllerReattachesIfDemandRacesWithDetach() {
        var nowMs = 5_000L
        var busy = false
        var reattachCalls = 0
        val waitFlags = mutableListOf<Boolean>()
        lateinit var controller: MirrorIdleSurfaceController
        controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { nowMs },
            isBusy = { busy },
            onDetach = {
                // Simulate a consumer becoming busy concurrently mid-detach!
                busy = true
                true
            },
            onReattach = { waitForFresh ->
                reattachCalls++
                waitFlags.add(waitForFresh)
                true
            },
        )
        controller.activate(0L)
        controller.onFirstFramePublished(0L)

        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertFalse(controller.isDetached)
        assertEquals(1, reattachCalls)
        assertEquals(listOf(true), waitFlags)
    }

    @Test
    fun idleSurfaceControllerKeepsDetachedTrueOnFailedReattachAndRetriesUntilSuccess() {
        var nowMs = 0L
        var reattachAttempts = 0
        var allowReattachToSucceed = false
        val controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { nowMs },
            isBusy = { false },
            onDetach = { true },
            onReattach = {
                reattachAttempts++
                allowReattachToSucceed
            },
        )
        controller.activate(0L)
        controller.onFirstFramePublished(0L)

        // Detach after 3s idle.
        nowMs = 3_000L
        assertTrue(controller.evaluateIdleDetachIfDue(nowMs))
        assertTrue(controller.isDetached)

        // First reattach fails transiently (e.g., rotation rebuild in progress):
        // MUST keep isDetached == true and isReattachPending == true instead of pretending attached!
        nowMs = 4_000L
        assertFalse(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = nowMs))
        assertEquals(1, reattachAttempts)
        assertTrue("Failed reattach must keep isDetached=true", controller.isDetached)
        assertTrue("Failed reattach must keep isReattachPending=true", controller.isReattachPending)
        assertFalse("Failed reattach disables future detaches for safety", controller.isDetachSupported)

        // Subsequent demand MUST retry onReattach instead of taking the attached fast-path!
        allowReattachToSucceed = true
        nowMs = 4_100L
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = nowMs))
        assertEquals(2, reattachAttempts)
        assertFalse(controller.isDetached)
        assertFalse(controller.isReattachPending)

        // Because detachSupported was disabled after the earlier failure, later idle does not re-detach.
        nowMs = 20_000L
        assertFalse(controller.evaluateIdleDetachIfDue(nowMs))
        assertFalse(controller.isDetached)
    }

    @Test
    fun idleSurfaceControllerRaceReattachFailureKeepsDetachedAndAllowsRetry() {
        var busy = false
        var reattachAttempts = 0
        var allowReattach = false
        val controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { 5_000L },
            isBusy = { busy },
            onDetach = {
                busy = true // concurrent demand mid-detach
                true
            },
            onReattach = {
                reattachAttempts++
                allowReattach
            },
        )
        controller.activate(0L)
        controller.onFirstFramePublished(0L)

        // Race recovery reattach fails -> must stay detached & pending so next demand retries!
        assertFalse(controller.evaluateIdleDetachIfDue(5_000L))
        assertEquals(1, reattachAttempts)
        assertTrue(controller.isDetached)
        assertTrue(controller.isReattachPending)

        allowReattach = true
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = true, nowMonoMs = 5_100L))
        assertEquals(2, reattachAttempts)
        assertFalse(controller.isDetached)
        assertFalse(controller.isReattachPending)
    }

    @Test
    fun idleSurfaceControllerMainThreadNonBlockingDemandNeverFailsReattachAndHandsOffToWorker() {
        var nowMs = 0L
        var busy = false
        var reattachCalls = 0
        var pendingTask: Runnable? = null
        val controller = MirrorIdleSurfaceController(
            idleGraceMs = 3_000L,
            clockMs = { nowMs },
            isBusy = { busy },
            scheduleCheck = { _, action -> pendingTask = action },
            cancelCheck = { action -> if (pendingTask === action) pendingTask = null },
            onDetach = { true },
            onReattach = {
                reattachCalls++
                true
            },
        )
        controller.activate(0L)
        controller.onFirstFramePublished(0L)
        assertNotNull(pendingTask)

        // Non-blocking main-thread demand while attached cancels pending detach and never calls onReattach.
        nowMs = 2_000L
        assertFalse(controller.recordDemandWithoutReattach(nowMs))
        assertEquals(0, reattachCalls)
        assertTrue(controller.isDetachSupported)

        // Idle past 3s -> detaches.
        nowMs = 5_000L
        assertTrue(controller.evaluateIdleDetachIfDue(nowMs))
        assertTrue(controller.isDetached)

        // Main-thread consumer transition (`allowReattach = false`) while detached:
        // NEVER invokes onReattach, preserves detachSupported=true, sets isReattachPending=true!
        busy = true
        nowMs = 6_000L
        controller.onConsumerStateChanged(nowMs, allowReattach = false)
        assertEquals(0, reattachCalls)
        assertTrue(controller.isDetached)
        assertTrue(controller.isReattachPending)
        assertTrue(controller.isDetachSupported)

        // Pump worker wakes up and runs blocking reattach -> succeeds cleanly and stays detach-capable!
        assertTrue(controller.noteDemandAndEnsureAttached(waitForFreshFrame = false, nowMonoMs = 6_010L))
        assertEquals(1, reattachCalls)
        assertFalse(controller.isDetached)
        assertFalse(controller.isReattachPending)
        assertTrue(controller.isDetachSupported)
    }

    // -------------------------------------------------------------------------
    // P1-6: Activity / WebView leak cleaner (NotificationPlugin.instance + PluginManager + WryActivity)
    // -------------------------------------------------------------------------

    private open class FakeBaseActivity {
        @Suppress("unused")
        private var mWebView: Any? = Any()

        fun currentWebViewRef(): Any? = mWebView
    }

    private class FakeActivity : FakeBaseActivity()

    private class FakePluginHandle(
        @Suppress("unused") val manager: FakePluginManager,
        @Suppress("unused") val instance: FakePlugin,
    )

    private open class FakePlugin(
        @Suppress("unused") private val activity: Any,
    ) {
        var handle: FakePluginHandle? = null
        val listeners: MutableMap<String, MutableList<Any>> = mutableMapOf("evt" to mutableListOf("ch"))
    }

    private class FakeNotificationPlugin(
        private val activity: Any,
        var webView: Any?,
    ) : FakePlugin(activity) {
        companion object {
            var instance: FakeNotificationPlugin? = null
        }
    }

    private class FakeAppPlugin(
        activity: Any,
        var webView: Any?,
    ) : FakePlugin(activity)

    private class FakePluginManager(
        @Suppress("unused") val activity: Any,
    ) {
        val plugins: HashMap<String, FakePluginHandle> = HashMap()
        var requestPermissionsCallback: Any? = Any()
        var startActivityForResultCallback: Any? = Any()
        var startIntentSenderForResultCallback: Any? = Any()
    }

    @Test
    fun activityLeakCleanerClearsOwnedNotificationPluginAndPluginManagerWithoutClobberingRecreatedActivity() {
        val act1 = FakeActivity()
        val pm1 = FakePluginManager(act1)
        val notif1 = FakeNotificationPlugin(act1, webView = Any())
        val app1 = FakeAppPlugin(act1, webView = Any())
        val hNotif1 = FakePluginHandle(pm1, notif1)
        val hApp1 = FakePluginHandle(pm1, app1)
        notif1.handle = hNotif1
        app1.handle = hApp1
        pm1.plugins["notification"] = hNotif1
        pm1.plugins["app"] = hApp1
        FakeNotificationPlugin.instance = notif1

        // Destroying act1 clears static NotificationPlugin.instance, plugin webViews/listeners, callbacks, and mWebView.
        assertTrue(
            ActivityLeakCleaner.clearNotificationPluginSingletonIfOwned(
                FakeNotificationPlugin::class.java,
                act1,
                pm1,
            ),
        )
        assertNull(FakeNotificationPlugin.instance)
        assertNull(notif1.webView)
        assertEquals(2, ActivityLeakCleaner.clearPluginManagerReferences(pm1))
        assertTrue(pm1.plugins.isEmpty())
        assertNull(app1.webView)
        assertTrue(app1.listeners.isEmpty())
        assertNull(app1.handle)
        assertNull(pm1.requestPermissionsCallback)
        assertNull(pm1.startActivityForResultCallback)
        assertNull(pm1.startIntentSenderForResultCallback)
        assertTrue(ActivityLeakCleaner.clearWryActivityWebViewField(act1))
        assertNull(act1.currentWebViewRef())

        // Recreated act2 registers a new NotificationPlugin.instance -> late destroy of act1 must NOT clobber act2!
        val act2 = FakeActivity()
        val pm2 = FakePluginManager(act2)
        val notif2 = FakeNotificationPlugin(act2, webView = Any())
        notif2.handle = FakePluginHandle(pm2, notif2)
        FakeNotificationPlugin.instance = notif2

        assertFalse(
            ActivityLeakCleaner.clearNotificationPluginSingletonIfOwned(
                FakeNotificationPlugin::class.java,
                act1,
                pm1,
            ),
        )
        assertSame(notif2, FakeNotificationPlugin.instance)
        assertNotNull(notif2.webView)

        // Cleanup static test field.
        FakeNotificationPlugin.instance = null
    }

    // -------------------------------------------------------------------------
    // P2-7: /proc/self/smaps top-buckets parser, mallinfo2() parser, and proactive trim wiring
    // -------------------------------------------------------------------------

    @Test
    fun smapsParserNormalizesAggregatesIgnoresSubMetricsAndReturnsTop15() {
        val sb = StringBuilder()
        fun addVma(addr: String, path: String, rssKb: Long, pssKb: Long, privDirtyKb: Long, swapPssKb: Long) {
            sb.append("$addr rw-p 00000000 00:00 0")
            if (path.isNotEmpty()) sb.append("          $path")
            sb.append('\n')
            sb.append("Size:               4096 kB\n")
            sb.append("Rss:                $rssKb kB\n")
            sb.append("Pss:                $pssKb kB\n")
            sb.append("Pss_Dirty:          $privDirtyKb kB\n")
            sb.append("Pss_Anon:           $pssKb kB\n")
            sb.append("Private_Dirty:      $privDirtyKb kB\n")
            sb.append("Swap:               ${swapPssKb + 999} kB\n")
            sb.append("SwapPss:            $swapPssKb kB\n")
        }

        // Two VMAs for scudo:primary -> should aggregate (204800 + 102400 = 307200 KiB = 300 MiB PSS, 51200 KiB = 50 MiB SwapPss)
        addVma("7000000000-7010000000", "[anon:scudo:primary]", rssKb = 210_000, pssKb = 204_800, privDirtyKb = 200_000, swapPssKb = 20_480)
        addVma("7010000000-7020000000", "[anon:scudo:primary]", rssKb = 105_000, pssKb = 102_400, privDirtyKb = 100_000, swapPssKb = 30_720)
        // scudo:secondary (100 MiB PSS + 25 MiB SwapPss = 125 MiB)
        addVma("7020000000-7030000000", "[anon:scudo:secondary]", rssKb = 102_400, pssKb = 102_400, privDirtyKb = 102_400, swapPssKb = 25_600)
        // .so with full APK path -> basename libmxu_lib.so (50 MiB PSS)
        addVma("7100000000-7104000000", "/data/app/~~abc/io.github.heptagon196.fgaa-xyz/lib/arm64/libmxu_lib.so", rssKb = 61_440, pssKb = 51_200, privDirtyKb = 1_024, swapPssKb = 0)
        // Two thread stacks -> merged into [anon:stack_and_tls]
        addVma("7200000000-7200100000", "[anon:stack_and_tls:23361]", rssKb = 1_024, pssKb = 1_024, privDirtyKb = 1_024, swapPssKb = 0)
        addVma("7200200000-7200300000", "[anon:stack_and_tls:23362]", rssKb = 2_048, pssKb = 2_048, privDirtyKb = 2_048, swapPssKb = 0)
        // dmabuf, kgsl, deleted apk, empty anon
        addVma("7300000000-7301000000", "/dmabuf", rssKb = 10_240, pssKb = 10_240, privDirtyKb = 10_240, swapPssKb = 0)
        addVma("7301000000-7302000000", "/dev/kgsl-3d0", rssKb = 8_192, pssKb = 8_192, privDirtyKb = 8_192, swapPssKb = 0)
        addVma("7302000000-7303000000", "/data/app/~~abc/base.apk (deleted)", rssKb = 20_480, pssKb = 16_384, privDirtyKb = 0, swapPssKb = 0)
        addVma("7303000000-7304000000", "", rssKb = 6_144, pssKb = 6_144, privDirtyKb = 6_144, swapPssKb = 1_024)
        // 10 extra small .so buckets to exceed the 15-bucket cap
        for (i in 1..10) {
            val kb = (i * 512).toLong()
            addVma("74${String.format("%08x", i * 0x1000)}-74${String.format("%08x", i * 0x1000 + 0x1000)}", "/system/lib64/libextra_$i.so", rssKb = kb, pssKb = kb, privDirtyKb = 0, swapPssKb = 0)
        }

        val buckets = AndroidRuntimeDiagnostics.parseProcSelfSmaps(
            BufferedReader(StringReader(sb.toString())),
            topLimit = AndroidRuntimeDiagnostics.DEFAULT_SMAPS_TOP_LIMIT,
        )

        assertEquals(15, buckets.size)
        // #1: [anon:scudo:primary] (300 MiB PSS + 50 MiB SwapPss)
        assertEquals("[anon:scudo:primary]", buckets[0].name)
        assertEquals(300.0, buckets[0].pssMiB, 0.01)
        assertEquals(50.0, buckets[0].swapPssMiB, 0.01)
        assertEquals(307.617, buckets[0].rssMiB, 0.01)
        assertEquals(292.968, buckets[0].privateDirtyMiB, 0.01)

        // #2: [anon:scudo:secondary]
        assertEquals("[anon:scudo:secondary]", buckets[1].name)
        assertEquals(100.0, buckets[1].pssMiB, 0.01)
        assertEquals(25.0, buckets[1].swapPssMiB, 0.01)

        // #3: libmxu_lib.so (no private path leaked!)
        assertEquals("libmxu_lib.so", buckets[2].name)
        assertEquals(50.0, buckets[2].pssMiB, 0.01)

        // Normalized names present without paths or "(deleted)"
        val byName = buckets.associateBy { it.name }
        assertTrue(byName.containsKey("base.apk"))
        assertTrue(byName.containsKey("[anon:dmabuf]"))
        assertTrue(byName.containsKey("kgsl"))
        assertTrue(byName.containsKey("[anon]"))
        assertTrue(byName.containsKey("[anon:stack_and_tls]"))
        assertEquals(3.0, byName["[anon:stack_and_tls]"]!!.pssMiB, 0.01)
        assertTrue(buckets.none { it.name.contains("/data/") })
    }

    @Test
    fun nativeAllocatorParserAndDiagnosticsSnapshotSerializeExpectedSchema() {
        val raw = """{"arenaBytes":1092616192,"uordblksBytes":531731456,"fordblksBytes":555638784,"hblkhdBytes":134217728}"""
        val parsed = AndroidRuntimeDiagnostics.parseNativeAllocatorStats(raw)
        assertNotNull(parsed)
        assertEquals(507.1, parsed!!.allocMiB, 0.1)
        assertEquals(529.9, parsed.freeMiB, 0.1)
        assertEquals(1042.0, parsed.arenaMiB, 0.1)
        assertEquals(128.0, parsed.mmapMiB, 0.1)

        assertNull(AndroidRuntimeDiagnostics.parseNativeAllocatorStats(null))
        assertNull(AndroidRuntimeDiagnostics.parseNativeAllocatorStats(""))
        assertNull(AndroidRuntimeDiagnostics.parseNativeAllocatorStats("{not-json"))

        val snap = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 120L,
            procSelfStat = null,
            procSelfStatm = null,
            threadStatLines = emptyList(),
            smapsTopBuckets = listOf(
                RuntimeSmapsBucket(
                    name = "[anon:scudo:primary]",
                    pssMiB = 123.456,
                    swapPssMiB = 12.344,
                    rssMiB = 130.0,
                    privateDirtyMiB = 120.5,
                ),
            ),
            nativeAllocator = parsed,
        ).toJson()

        val smapsArr = snap["smapsTopBuckets"]!!.jsonArray
        assertEquals(1, smapsArr.size)
        val b0 = smapsArr[0].jsonObject
        assertEquals("[anon:scudo:primary]", b0["name"]!!.jsonPrimitive.content)
        assertEquals(123.46, b0["pssMiB"]!!.jsonPrimitive.double, 0.001)
        assertEquals(12.34, b0["swapPssMiB"]!!.jsonPrimitive.double, 0.001)
        assertEquals(130.0, b0["rssMiB"]!!.jsonPrimitive.double, 0.001)
        assertEquals(120.5, b0["privateDirtyMiB"]!!.jsonPrimitive.double, 0.001)

        val allocObj = snap["nativeAllocator"]!!.jsonObject
        assertEquals(507.1, allocObj["allocMiB"]!!.jsonPrimitive.double, 0.1)
        assertEquals(529.9, allocObj["freeMiB"]!!.jsonPrimitive.double, 0.1)
        assertEquals(1042.0, allocObj["arenaMiB"]!!.jsonPrimitive.double, 0.1)
        assertEquals(128.0, allocObj["mmapMiB"]!!.jsonPrimitive.double, 0.1)

        val nullAllocSnap = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 120L,
            procSelfStat = null,
            procSelfStatm = null,
            threadStatLines = emptyList(),
        ).toJson()
        assertEquals(JsonNull, nullAllocSnap["nativeAllocator"])
        assertEquals(0, nullAllocSnap["smapsTopBuckets"]!!.jsonArray.size)
    }

    private class FakeJvmStaticOcrService {
        companion object {
            var evictCalls = 0
            @JvmStatic
            fun evictIdleOcrRuntime(): Int {
                evictCalls++
                return 2
            }
        }
    }

    private class FakeCompanionOnlyOcrService {
        companion object {
            var evictCalls = 0
            fun evictIdleOcrRuntime(): Int {
                evictCalls++
                return 3
            }
        }
    }

    @Test
    fun proactiveBattleTrimExecutorRunsOcrEvictionAndHeapPurgeInOrderAndHandlesReflection() {
        val order = mutableListOf<String>()
        val runningOutcome = ProactiveBattleTrimExecutor.run(
            isTaskRunning = { true },
            trimRust = { order.add("rust"); true },
            evictNonBattleVision = { order.add("vision_non_battle"); 1 },
            evictIdleVision = { order.add("vision_idle"); 4 },
            evictIdleOcr = { order.add("ocr"); 1 },
            clearWebViewRamCache = { order.add("webview") },
            purgeNativeHeap = { order.add("purge"); true },
        )
        assertEquals(listOf("rust", "vision_non_battle", "ocr", "webview", "purge"), order)
        assertTrue(runningOutcome.rustEvicted)
        assertEquals(1, runningOutcome.nonBattleVisionEvicted)
        assertEquals(0, runningOutcome.idleVisionEvicted)
        assertEquals(1, runningOutcome.ocrEvicted)
        assertTrue(runningOutcome.heapPurged)
        assertEquals(
            "ProactiveBattleMemoryTrim rustEvicted=true nonBattleVisionEvicted=1 ocrEvicted=1 heapPurged=true",
            runningOutcome.summaryLog(),
        )

        order.clear()
        val idleOutcome = ProactiveBattleTrimExecutor.run(
            isTaskRunning = { false },
            trimRust = { order.add("rust"); false },
            evictNonBattleVision = { order.add("vision_non_battle"); 1 },
            evictIdleVision = { order.add("vision_idle"); 2 },
            evictIdleOcr = { order.add("ocr"); 1 },
            clearWebViewRamCache = null,
            purgeNativeHeap = { order.add("purge"); true },
        )
        assertEquals(listOf("rust", "vision_idle", "ocr", "purge"), order)
        assertEquals(0, idleOutcome.nonBattleVisionEvicted)
        assertEquals(2, idleOutcome.idleVisionEvicted)
        assertTrue(idleOutcome.summaryLog().contains("idleVisionEvicted=2"))
        assertTrue(idleOutcome.summaryLog().contains("ocrEvicted=1"))
        assertTrue(idleOutcome.summaryLog().contains("heapPurged=true"))

        // Reflection supports both @JvmStatic and Companion-only methods and is a safe no-op when absent.
        FakeJvmStaticOcrService.evictCalls = 0
        FakeCompanionOnlyOcrService.evictCalls = 0
        assertEquals(
            2,
            ProactiveBattleTrimExecutor.invokeReflectiveStaticInt(
                FakeJvmStaticOcrService::class.java.name,
                "evictIdleOcrRuntime",
            ),
        )
        assertEquals(1, FakeJvmStaticOcrService.evictCalls)
        assertEquals(
            3,
            ProactiveBattleTrimExecutor.invokeReflectiveStaticInt(
                FakeCompanionOnlyOcrService::class.java.name,
                "evictIdleOcrRuntime",
            ),
        )
        assertEquals(1, FakeCompanionOnlyOcrService.evictCalls)
        assertEquals(
            0,
            ProactiveBattleTrimExecutor.invokeReflectiveStaticInt(
                "io.github.fgaa.host.NonExistentService",
                "evictIdleOcrRuntime",
            ),
        )
    }

    @Test
    fun memoryPressureDispatcherCallsOcrEvictAndPurgeNativeHeap() {
        val logs = mutableListOf<String>()
        var ocrCalls = 0
        var purgeCalls = 0
        val dispatcher = MemoryPressureDispatcher(
            clockMs = { 10_000L },
            isTaskRunning = { false },
            submitAsync = { it.run() },
            notifyRustTrim = { true },
            evictIdleAvatarVision = { 1 },
            evictNonBattleAvatarVision = { 0 },
            evictIdleOcrRuntime = {
                ocrCalls++
                1
            },
            purgeNativeHeap = {
                purgeCalls++
                true
            },
            onLog = { msg, _ -> logs.add(msg) },
        )

        assertTrue(dispatcher.dispatch(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND))
        assertEquals(1, ocrCalls)
        assertEquals(1, purgeCalls)
        assertEquals(1, logs.size)
        assertTrue(logs[0].contains("ocrEvicted=1"))
        assertTrue(logs[0].contains("heapPurged=true"))
    }

    // -------------------------------------------------------------------------
    // r8: Shizuku recreate-on-reattach + Binder Surface.release() + MediaProjection policy
    //     + smaps_rollup SwapPss + ScriptOutcome.failed logging
    // -------------------------------------------------------------------------

    @Test
    fun shizukuMirrorDisplaySlotReleasesAndRecreatesDisplayAndReleasesBinderSurfaces() {
        val events = mutableListOf<String>()
        var nextDisplayId = 100
        var failNextCreate = false
        val createdSpecs = mutableListOf<MirrorDisplaySpec>()

        val slot = ShizukuMirrorDisplaySlot<String, String>(
            createDisplay = { spec, surface ->
                if (failNextCreate) {
                    failNextCreate = false
                    throw IllegalStateException("simulated createVirtualDisplay failure")
                }
                val id = "vd-${++nextDisplayId}"
                createdSpecs.add(spec)
                events.add("create:$id:$surface")
                id
            },
            releaseDisplay = { display -> events.add("releaseDisplay:$display") },
            releaseOwnedSurface = { surface -> events.add("releaseSurface:$surface") },
        )

        val spec = MirrorDisplaySpec(
            displayWidth = 2400,
            displayHeight = 1080,
            captureWidth = 1600,
            captureHeight = 720,
            densityDpi = 450,
            externalSurfaceMode = true,
        )

        // Initial start creates display #1 and adopts binderSurface1.
        assertEquals("vd-101", slot.startExternal(spec, "binderSurface1"))
        assertTrue(slot.isActive)
        assertFalse(slot.isDetached)
        assertEquals("vd-101", slot.currentDisplay)
        assertEquals(listOf("create:vd-101:binderSurface1"), events)

        // Idle detach MUST release display FIRST, then release binderSurface1 (zero CloseGuard leak!).
        events.clear()
        assertTrue(slot.detach())
        assertTrue(slot.isActive)
        assertTrue(slot.isDetached)
        assertNull(slot.currentDisplay)
        assertEquals(listOf("releaseDisplay:vd-101", "releaseSurface:binderSurface1"), events)

        // On-demand reattach recreates a brand-new VirtualDisplay with the saved spec + binderSurface2!
        events.clear()
        assertTrue(slot.reattachExternal("binderSurface2"))
        assertFalse(slot.isDetached)
        assertEquals("vd-102", slot.currentDisplay)
        assertEquals(listOf("create:vd-102:binderSurface2"), events)
        assertEquals(2, createdSpecs.size)
        assertEquals(spec, createdSpecs[1])

        // Reattaching while already attached replaces display & releases old display BEFORE old surface.
        events.clear()
        assertTrue(slot.reattachExternal("binderSurface3"))
        assertEquals("vd-103", slot.currentDisplay)
        assertEquals(
            listOf("releaseDisplay:vd-102", "releaseSurface:binderSurface2", "create:vd-103:binderSurface3"),
            events,
        )

        // Failed reattach releases the incoming Binder surface immediately and keeps slot detached.
        events.clear()
        assertTrue(slot.detach())
        events.clear()
        failNextCreate = true
        var threw = false
        try {
            slot.reattachExternal("binderSurfaceFailed")
        } catch (_: IllegalStateException) {
            threw = true
        }
        assertTrue(threw)
        assertTrue(slot.isDetached)
        assertNull(slot.currentDisplay)
        assertEquals(listOf("releaseSurface:binderSurfaceFailed"), events)

        // Subsequent reattach recovers cleanly and releaseAll releases display + owned surface.
        events.clear()
        assertTrue(slot.reattachExternal("binderSurface4"))
        assertFalse(slot.isDetached)
        slot.releaseAll()
        assertFalse(slot.isActive)
        assertNull(slot.currentDisplay)
        assertEquals(
            listOf("create:vd-104:binderSurface4", "releaseDisplay:vd-104", "releaseSurface:binderSurface4"),
            events,
        )

        // Reattach after releaseAll releases incoming surface and returns false.
        events.clear()
        assertFalse(slot.reattachExternal("orphanSurface"))
        assertEquals(listOf("releaseSurface:orphanSurface"), events)
    }

    @Test
    fun shizukuMirrorDisplaySlotPipeModeRecreatesDisplayWithoutEverReleasingReaderSurface() {
        val events = mutableListOf<String>()
        var nextDisplayId = 200
        val slot = ShizukuMirrorDisplaySlot<String, String>(
            createDisplay = { _, surface ->
                val id = "pipe-vd-${++nextDisplayId}"
                events.add("create:$id:$surface")
                id
            },
            releaseDisplay = { display -> events.add("releaseDisplay:$display") },
            releaseOwnedSurface = { surface -> events.add("UNEXPECTED_SURFACE_RELEASE:$surface") },
        )

        val pipeSpec = MirrorDisplaySpec(
            displayWidth = 2400,
            displayHeight = 1080,
            captureWidth = 1600,
            captureHeight = 720,
            densityDpi = 450,
            externalSurfaceMode = false,
        )

        slot.startPipe(pipeSpec, "imageReaderSurface")
        assertTrue(slot.detach())
        assertTrue(slot.isDetached)
        assertTrue(slot.reattachPipe("imageReaderSurface"))
        assertFalse(slot.isDetached)
        assertEquals("pipe-vd-202", slot.currentDisplay)
        slot.releaseAll()

        assertEquals(
            listOf(
                "create:pipe-vd-201:imageReaderSurface",
                "releaseDisplay:pipe-vd-201",
                "create:pipe-vd-202:imageReaderSurface",
                "releaseDisplay:pipe-vd-202",
            ),
            events,
        )
        assertTrue(events.none { it.startsWith("UNEXPECTED_SURFACE_RELEASE:") })
    }

    @Test
    fun mediaProjectionPolicyKeeps12HzCapAndDisablesIdleSurfaceDetach() {
        assertEquals(12f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(34), 0.001f)
        assertEquals(12f, MirrorVirtualDisplayPolicy.targetRefreshRateHz(36), 0.001f)
        assertFalse(
            "MediaProjection must NOT call setSurface(null) while idle on Android 14-16",
            MirrorVirtualDisplayPolicy.shouldEnableMediaProjectionIdleDetach(),
        )
    }

    @Test
    fun smapsRollupSwapPssOverridesUnproportionalDebugSwapAndFallsBackCleanly() {
        val smapsRollup = """
            12c00000-7ffffffff000 ---p 00000000 00:00 0                              [rollup]
            Rss:              413140 kB
            Pss:              210471 kB
            Shared_Clean:     231000 kB
            Private_Dirty:     89476 kB
            Swap:              27580 kB
            SwapPss:             100 kB
            Locked:                0 kB
        """.trimIndent()

        // Directly parses SwapPss (100 kB = 0.0977 MiB) and ignores unproportional Swap (27580 kB = 26.93 MiB).
        val parsed = AndroidRuntimeDiagnostics.parseProcSmapsRollupSwapPssMiB(smapsRollup)
        assertNotNull(parsed)
        assertEquals(100.0 / 1024.0, parsed!!, 0.0001)

        // In collectFromSources, smaps_rollup SwapPss overrides Debug.MemoryInfo's inflated summary.total-swap.
        val snap = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 60L,
            procSelfStat = null,
            procSelfStatm = null,
            threadStatLines = emptyList(),
            debugMemory = RuntimeMemorySnapshot(pssTotal = 205.5, swapPss = 26.93),
            procSelfSmapsRollup = smapsRollup,
        ).toJson()
        val mem = snap["memoryMiB"]!!.jsonObject
        assertEquals(0.1, mem["swapPss"]!!.jsonPrimitive.double, 0.001)

        // Zero SwapPss in smaps_rollup still overrides Debug.MemoryInfo (returns 0.0, not 26.93!).
        val zeroRollup = "Swap: 27580 kB\nSwapPss: 0 kB\n"
        val zeroSnap = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 60L,
            procSelfStat = null,
            procSelfStatm = null,
            threadStatLines = emptyList(),
            debugMemory = RuntimeMemorySnapshot(pssTotal = 205.5, swapPss = 26.93),
            procSelfSmapsRollup = zeroRollup,
        ).toJson()
        assertEquals(0.0, zeroSnap["memoryMiB"]!!.jsonObject["swapPss"]!!.jsonPrimitive.double, 0.001)

        // When smaps_rollup is unreadable/missing/malformed, falls back cleanly to Debug.MemoryInfo.
        assertNull(AndroidRuntimeDiagnostics.parseProcSmapsRollupSwapPssMiB(null))
        assertNull(AndroidRuntimeDiagnostics.parseProcSmapsRollupSwapPssMiB("Swap: 27580 kB\n"))
        assertNull(AndroidRuntimeDiagnostics.parseProcSmapsRollupSwapPssMiB("SwapPss: not-a-number\n"))
        val fallbackSnap = AndroidRuntimeDiagnostics.collectFromSources(
            wallTimeMs = 1735298000000L,
            processUptimeSecs = 60L,
            procSelfStat = null,
            procSelfStatm = null,
            threadStatLines = emptyList(),
            debugMemory = RuntimeMemorySnapshot(pssTotal = 205.5, swapPss = 12.34),
            procSelfSmapsRollup = null,
        ).toJson()
        assertEquals(12.34, fallbackSnap["memoryMiB"]!!.jsonObject["swapPss"]!!.jsonPrimitive.double, 0.001)
    }

    @Test
    fun nativeRunOutcomeLoggerFormatsFailedAndAbnormalOutcomesWithoutLoggingNormalCompletion() {
        // Real TaskEvents.finish() shape: no payload.mode, incident embedded under payload.details.incident
        // with "observed" (matching NativeIncidentSnapshot.toJson()), plus errorClass/type/detail.
        val taskEventsFinishShape = buildJsonObject {
            put("event", "finished")
            put(
                "payload",
                buildJsonObject {
                    put("status", "failed")
                    put("reason", "execution_error")
                    put(
                        "details",
                        buildJsonObject {
                            put("type", "IllegalStateException")
                            put("errorClass", "java.lang.IllegalStateException")
                            put("message", "Mirror display returned black frames")
                            put("detail", "IllegalStateException: Mirror display returned black frames")
                            put(
                                "incident",
                                buildJsonObject {
                                    put("firstAnomalyStep", "fga_runner")
                                    put("observed", "status=failed,reason=execution_error,detail=black frames")
                                },
                            )
                        },
                    )
                },
            )
        }
        val failedLog = NativeRunOutcomeLogger.formatFinishedFailureLog(
            taskId = 42L,
            event = taskEventsFinishShape,
            isDetection = false,
            fallbackMode = "Battle",
        )
        assertNotNull(failedLog)
        assertTrue(failedLog!!.contains("taskId=42"))
        assertTrue(failedLog.contains("mode=Battle"))
        assertTrue(failedLog.contains("status=failed"))
        assertTrue(failedLog.contains("reason=execution_error"))
        assertTrue(failedLog.contains("step=fga_runner"))
        assertTrue(failedLog.contains("exception=java.lang.IllegalStateException"))
        assertTrue(failedLog.contains("detail=Mirror display returned black frames"))

        // Null-message exception (e.g. NullPointerException()): details.message == "", falls back to details.detail + details.type!
        val nullMsgEvent = buildJsonObject {
            put("event", "finished")
            put(
                "payload",
                buildJsonObject {
                    put("status", "failed")
                    put("reason", "execution_error")
                    put(
                        "details",
                        buildJsonObject {
                            put("type", "NullPointerException")
                            put("message", "")
                            put("detail", "NullPointerException")
                            put(
                                "incident",
                                buildJsonObject {
                                    put("firstAnomalyStep", "battle_loop")
                                    put("observed", "status=failed,reason=execution_error")
                                },
                            )
                        },
                    )
                },
            )
        }
        val nullMsgLog = NativeRunOutcomeLogger.formatFinishedFailureLog(
            taskId = 43L,
            event = nullMsgEvent,
            fallbackMode = "Battle",
        )
        assertNotNull(nullMsgLog)
        assertTrue(nullMsgLog!!.contains("mode=Battle"))
        assertTrue(nullMsgLog.contains("step=battle_loop"))
        assertTrue(nullMsgLog.contains("exception=NullPointerException"))
        assertTrue(nullMsgLog.contains("detail=NullPointerException"))

        // When details has no message/detail, falls back to details.incident.observed!
        val observedFallbackEvent = buildJsonObject {
            put("event", "finished")
            put(
                "payload",
                buildJsonObject {
                    put("status", "failed")
                    put("reason", "execution_error")
                    put(
                        "details",
                        buildJsonObject {
                            put(
                                "incident",
                                buildJsonObject {
                                    put("firstAnomalyStep", "support_probe")
                                    put("observed", "status=failed,reason=execution_error,detail=stale surface")
                                },
                            )
                        },
                    )
                },
            )
        }
        val observedLog = NativeRunOutcomeLogger.formatFinishedFailureLog(
            taskId = 44L,
            event = observedFallbackEvent,
            fallbackMode = "Battle",
        )
        assertNotNull(observedLog)
        assertTrue(observedLog!!.contains("step=support_probe"))
        assertTrue(observedLog.contains("detail=status=failed,reason=execution_error,detail=stale surface"))

        // Normal completion or normal user stop returns null (no spurious warning log).
        val normalEvent = buildJsonObject {
            put("event", "finished")
            put(
                "payload",
                buildJsonObject {
                    put("status", "completed")
                    put("reason", "limit_runs")
                },
            )
        }
        assertNull(NativeRunOutcomeLogger.formatFinishedFailureLog(45L, normalEvent, fallbackMode = "Battle"))

        // Uncaught agentError formats exception class + sanitized detail.
        val errLog = NativeRunOutcomeLogger.formatAgentErrorLog(
            46L,
            IllegalStateException("Capture session dropped"),
        )
        assertTrue(errLog.contains("taskId=46"))
        assertTrue(errLog.contains("exception=java.lang.IllegalStateException"))
        assertTrue(errLog.contains("detail=Capture session dropped"))
    }
}
