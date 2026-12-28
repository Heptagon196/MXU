package io.github.heptagon196.fgaa

import android.content.Context
import android.content.ContextWrapper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayAppearanceTest {
    @After
    fun cleanupCache() {
        OverlayAppearance.resetForTest()
    }

    private fun allocateStubContext(): Context {
        val unsafeClass = Class.forName("sun.misc.Unsafe")
        val theUnsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        val allocateInstance = unsafeClass.getMethod("allocateInstance", Class::class.java)
        return allocateInstance.invoke(theUnsafe, ContextWrapper::class.java) as Context
    }

    @Test
    fun parsesHexColorsAndHandlesInvalidValues() {
        assertEquals(0xFF1A4A8E.toInt(), OverlayColorMath.parseHexOrNull("#1A4A8E"))
        assertEquals(0xFF1A4A8E.toInt(), OverlayColorMath.parseHexOrNull("  #1a4a8e  "))
        assertEquals(0xFF336699.toInt(), OverlayColorMath.parseHexOrNull("#369"))
        assertEquals(0x80112233.toInt(), OverlayColorMath.parseHexOrNull("#80112233"))
        assertNull(OverlayColorMath.parseHexOrNull(""))
        assertNull(OverlayColorMath.parseHexOrNull("1a4a8e"))
        assertNull(OverlayColorMath.parseHexOrNull("#zzzzzz"))
        assertNull(OverlayColorMath.parseHexOrNull("#12345"))
    }

    @Test
    fun computesContrastSafeForegroundForPearlAndDeepseaAccents() {
        val deepsea = 0xFF1A4A8E.toInt()
        val pearl = 0xFFD1D5DB.toInt()
        assertEquals(0xFFFFFFFF.toInt(), OverlayColorMath.textOnFill(deepsea))
        assertEquals(0xFF1B2532.toInt(), OverlayColorMath.textOnFill(pearl))

        val darkSurface = OverlayColors.DEFAULT_DARK.bgSecondary
        val darkText = OverlayColors.DEFAULT_DARK.textPrimary
        val readableOnDark = OverlayColorMath.readableTint(deepsea, darkSurface, darkText)
        assertTrue(OverlayColorMath.contrastRatio(readableOnDark, darkSurface) >= 4.5)

        val lightSurface = OverlayColors.DEFAULT_LIGHT.bgSecondary
        val lightText = OverlayColors.DEFAULT_LIGHT.textPrimary
        val readableOnLight = OverlayColorMath.readableTint(pearl, lightSurface, lightText)
        assertTrue(OverlayColorMath.contrastRatio(readableOnLight, lightSurface) >= 4.5)
    }

    @Test
    fun cacheHitInCurrentReturnsImmediatelyWithoutTouchingAndroidResources() {
        // Astra P2 #24: stub context has null mBase and throws if getResources()/getSharedPreferences() is called.
        val cached = OverlayAppearance.defaultSnapshot(systemDark = true, version = 42L)
        OverlayAppearance.installCachedSnapshotForTest("""{"dark":true}""", cached)
        val stubCtx = allocateStubContext()
        assertSame(cached, OverlayAppearance.current(stubCtx))
    }

    @Test
    fun parsesFullBridgeAppearancePayloadMatchingWireContractAndNewKeys() {
        val payload = """
            {
              "dark": true,
              "language": "zh-CN",
              "colors": {
                "bgPrimary": "#101216",
                "bgSecondary": "#1c2026",
                "bgTertiary": "#16191f",
                "bgHover": "#2a303a",
                "textPrimary": "#f5f7fa",
                "textSecondary": "#c0c7d1",
                "textMuted": "#8e97a4",
                "border": "#343b46",
                "accent": "#d1d5db",
                "onAccent": "#1b2532",
                "error": "#ef4444",
                "warning": "#f59e0b",
                "success": "#10b981"
              },
              "strings": {
                "modeTitle": "启动自动化",
                "presetsTab": "预设任务",
                "currentPageTab": "当前页面",
                "start": "开始",
                "cancel": "取消",
                "close": "关闭",
                "retry": "重试",
                "openApp": "打开 FGAA",
                "detecting": "识别中…",
                "detectPage": "识别当前游戏页面",
                "cancelDetection": "取消页面识别",
                "manualChoose": "手动选择功能",
                "chooseConfig": "选择要运行的配置",
                "otherFunctions": "其他功能",
                "resetLimits": "重置限制",
                "serverLabel": "游戏服务器",
                "autoDetectedServer": "已自动识别",
                "noPresets": "请先配置任务",
                "noMatchingConfig": "没有匹配的配置",
                "detectionConfirm": "请核对页面",
                "startFailedTitle": "启动失败",
                "configChanged": "配置已更新",
                "launchFailedDetail": "启动异常",
                "detectionFailed": "识别失败",
                "invalidNumber": "请输入 %1${'$'}d 到 %2${'$'}d 之间的整数。",
                "decreaseField": "减少 %1${'$'}s",
                "increaseField": "增加 %1${'$'}s",
                "clearSearch": "清空搜索",
                "detectedFallback": "默认建议：战斗",
                "unsupportedMode": "当前页面暂不支持",
                "serverMismatchTitle": "区服不一致",
                "serverMismatchWarning": "预设为 %1${'$'}s，前台为 %2${'$'}s",
                "sqConfirmTitle": "确认使用圣晶石",
                "sqConfirmWarning": "将消耗圣晶石恢复体力",
                "startWithRuns": "开始 · %1${'$'}d 局",
                "stopAfterRunPending": "正在应用本局后停…",
                "noBattleConfigsHint": "当前区服暂无战斗配置",
                "stopReasons": {
                  "inventory_full": "背包已满",
                  "ap_exhausted": "体力已耗尽"
                },
                "pause": "暂停",
                "resume": "继续",
                "pausePending": "等待确认…",
                "stop": "停止任务",
                "stopAfterRun": "本局后停止",
                "cancelStopAfterRun": "取消本局后停止",
                "stopAfterRunArmed": "本局后停止",
                "runsLabel": "局数",
                "refillsLabel": "吃果",
                "ceDropsLabel": "礼装",
                "remoteConnected": "PC 已连接",
                "remoteRoleObserver": "只读",
                "remoteRoleTuner": "可调优",
                "remoteRoleOperator": "可控制",
                "remoteDisconnectDesc": "点击断开",
                "searchPlaceholder": "搜索配置…",
                "noSearchResults": "无匹配结果",
                "quickLaunch": "快速启动",
                "battleConfigs": "战斗配置",
                "utilityModes": "其他工具",
                "recentTag": "最近",
                "lastStopNotice": "上次停止",
                "backToLauncher": "返回",
                "detectedPrefix": "已识别",
                "rescanPage": "重测",
                "noExtraOptionsHint": "当前模式无需额外参数，点击开始即可运行。",
                "servers": {
                  "Cn": "国服",
                  "Tw": "台服",
                  "Jp": "日服",
                  "Jp BFGO": "日服 BFGO",
                  "En": "美服",
                  "En BFGO": "美服 BFGO",
                  "Kr": "韩服"
                },
                "modes": {
                  "Battle": "自动刷本",
                  "FP": "友情点召唤",
                  "Lottery": "无限池抽箱",
                  "PresentBox": "礼物盒领取",
                  "CEBomb": "礼装搓丸子",
                  "ServantLevel": "从者强化",
                  "SupportImageMaker": "助战截图采集",
                  "Navigate": "副本导航",
                  "StartGame": "启动游戏"
                }
              }
            }
        """.trimIndent()

        val parsed = OverlayAppearance.parseFromJson(payload, systemDark = false, version = 7L)
        assertTrue(parsed.dark)
        assertEquals("zh-CN", parsed.language)
        assertEquals(7L, parsed.version)
        assertEquals(0xFFD1D5DB.toInt(), parsed.colors.accent)
        assertEquals(0xFF1B2532.toInt(), parsed.colors.onAccent)
        assertEquals("减少 周回次数", parsed.strings.formatDecreaseField("周回次数"))
        assertEquals("增加 周回次数", parsed.strings.formatIncreaseField("周回次数"))
        assertEquals("清空搜索", parsed.strings.clearSearch)
        assertEquals("默认建议：战斗", parsed.strings.detectedFallback)
        assertEquals("开始 · 10 局", parsed.strings.formatStartWithRuns(10))
        assertEquals("预设为 国服，前台为 日服", parsed.strings.formatServerMismatchWarning("国服", "日服"))
        assertEquals("背包已满", parsed.strings.localizeStopReason("inventory_full"))
        assertEquals("体力已耗尽", parsed.strings.localizeStopReason("AP_EXHAUSTED"))
        assertEquals("Custom fallback detail", parsed.strings.localizeStopReason("unknown_code", "Custom fallback detail"))
    }

    @Test
    fun fallsBackCleanlyOnMissingMalformedOrPartialJson() {
        val fallbackStrings = OverlayStrings(modeTitle = "Fallback Title", start = "Go")
        val fromNull = OverlayAppearance.parseFromJson(null, systemDark = true, fallbackStrings = fallbackStrings)
        assertTrue(fromNull.dark)
        assertEquals(OverlayColors.DEFAULT_DARK, fromNull.colors)
        assertEquals("Fallback Title", fromNull.strings.modeTitle)

        val fromBroken = OverlayAppearance.parseFromJson("{not-valid", systemDark = false, fallbackStrings = fallbackStrings)
        assertFalse(fromBroken.dark)
        assertEquals(OverlayColors.DEFAULT_LIGHT, fromBroken.colors)
        assertEquals("Go", fromBroken.strings.start)

        val partial = """{"dark":false,"colors":{"accent":"#d1d5db","bgPrimary":"bad-color"},"strings":{"start":"Run"}}"""
        val fromPartial = OverlayAppearance.parseFromJson(partial, systemDark = true, fallbackStrings = fallbackStrings)
        assertFalse(fromPartial.dark)
        assertEquals(OverlayColors.DEFAULT_LIGHT.bgPrimary, fromPartial.colors.bgPrimary)
        assertEquals(0xFFD1D5DB.toInt(), fromPartial.colors.accent)
        assertEquals(0xFF1B2532.toInt(), fromPartial.colors.onAccent)
        assertEquals("Run", fromPartial.strings.start)
        assertEquals("Fallback Title", fromPartial.strings.modeTitle)
    }

    @Test
    fun liveStatusStoreAtomicUpdatesPreventStopAfterRunClobberAndExcludeDetectFromOutcome() {
        val store = OverlayLiveStatusStore()
        store.beginRun(taskId = 10L, runEpoch = 1L, parameter = """{"mode":"Battle","server":"Cn"}""")

        // Concurrent engine event updates + user stopAfterRun toggle must NEVER overwrite each other (Astra P1 #14).
        val pool = Executors.newFixedThreadPool(2)
        val latch = CountDownLatch(2)
        pool.execute {
            try {
                for (run in 1..200) {
                    val evt = Json.parseToJsonElement(
                        """{"event":"resourceConsumption","payload":{"completedRuns":$run,"refills":${run / 2},"ceDrops":1}}""",
                    ).jsonObject
                    store.applyEvent(taskId = 10L, runEpoch = 1L, isDetection = false, event = evt)
                }
            } finally {
                latch.countDown()
            }
        }
        pool.execute {
            try {
                Thread.sleep(1)
                store.markStopAfterRunRequested(taskId = 10L, runEpoch = 1L, enabled = true)
            } finally {
                latch.countDown()
            }
        }
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        pool.shutdown()

        val mid = store.currentStatus()
        assertEquals(200, mid.completedRuns)
        assertEquals(100, mid.refills)
        assertTrue("stopAfterRun must NEVER be clobbered by concurrent counter updates", mid.stopAfterRun)
        assertEquals(StopAfterRunState.REQUESTED, mid.stopAfterRunState)

        // Engine confirms via `runOptions` -> transitions REQUESTED -> APPLIED
        store.applyEvent(
            taskId = 10L,
            runEpoch = 1L,
            isDetection = false,
            event = Json.parseToJsonElement("""{"event":"runOptions","payload":{"stopAfterRun":true}}""").jsonObject,
        )
        assertEquals(StopAfterRunState.APPLIED, store.currentStatus().stopAfterRunState)

        // Stale event for a DIFFERENT taskId/runEpoch is ignored!
        store.applyEvent(
            taskId = 99L,
            runEpoch = 99L,
            isDetection = false,
            event = Json.parseToJsonElement("""{"event":"runOptions","payload":{"stopAfterRun":false}}""").jsonObject,
        )
        assertTrue(store.currentStatus().stopAfterRun)

        // Task 10 finishes abnormally with inventory_full -> recorded as lastExecutableOutcome!
        store.applyEvent(
            taskId = 10L,
            runEpoch = 1L,
            isDetection = false,
            event = Json.parseToJsonElement(
                """{"event":"finished","runId":"run-battle-10","payload":{"status":"attention","reason":"inventory_full","mode":"Battle"}}""",
            ).jsonObject,
        )
        store.finishRun(taskId = 10L, runEpoch = 1L, isDetection = false, fallbackReason = "", fallbackStatus = "", receivedFinishedEvent = true)

        val battleOutcome = store.lastExecutableOutcome()
        assertNotNull(battleOutcome)
        assertEquals("run-battle-10", battleOutcome!!.runId)
        assertEquals("inventory_full", battleOutcome.reason)
        assertTrue(battleOutcome.abnormal)

        // Subsequent Detect run completes with launcher_detected -> MUST NOT overwrite lastExecutableOutcome (Astra P2 #23)!
        store.beginRun(taskId = 11L, runEpoch = 2L, parameter = """{"mode":"Detect","server":"Cn"}""")
        store.applyEvent(
            taskId = 11L,
            runEpoch = 2L,
            isDetection = true,
            event = Json.parseToJsonElement(
                """{"event":"finished","runId":"run-detect-11","payload":{"status":"completed","reason":"launcher_detected","mode":"Detect"}}""",
            ).jsonObject,
        )
        store.finishRun(taskId = 11L, runEpoch = 2L, isDetection = true, fallbackReason = "", fallbackStatus = "", receivedFinishedEvent = true)

        val preservedOutcome = store.lastExecutableOutcome()
        assertEquals("run-battle-10", preservedOutcome?.runId)
        assertEquals("inventory_full", preservedOutcome?.reason)
        assertTrue(preservedOutcome?.abnormal == true)

        // Normal completion (run_limit) replaces outcome and marks abnormal = false
        store.beginRun(taskId = 12L, runEpoch = 3L, parameter = """{"mode":"Battle","server":"Cn"}""")
        store.applyEvent(
            taskId = 12L,
            runEpoch = 3L,
            isDetection = false,
            event = Json.parseToJsonElement(
                """{"event":"finished","runId":"run-battle-12","payload":{"status":"completed","reason":"run_limit","mode":"Battle"}}""",
            ).jsonObject,
        )
        store.finishRun(taskId = 12L, runEpoch = 3L, isDetection = false, fallbackReason = "", fallbackStatus = "", receivedFinishedEvent = true)
        assertEquals("run-battle-12", store.lastExecutableOutcome()?.runId)
        assertFalse(store.lastExecutableOutcome()!!.abnormal)
    }

    @Test
    fun liveStatusReducerPreventsCeDropDoubleCountAndPreservesNonBattleOutcomeMode() {
        val store = OverlayLiveStatusStore()

        // 1. Unified `resourceConsumption(ceDrops=2)` followed immediately by `notify(code="CEDropped")`
        // must keep live pill ceDrops == 2 (never double-count to 3).
        store.beginRun(taskId = 20L, runEpoch = 1L, parameter = """{"mode":"Battle","server":"Cn"}""")
        store.applyEvent(
            taskId = 20L,
            runEpoch = 1L,
            isDetection = false,
            event = Json.parseToJsonElement(
                """{"event":"resourceConsumption","payload":{"mode":"Battle","server":"Cn","refills":0,"completedRuns":1,"ceDrops":2}}""",
            ).jsonObject,
        )
        store.applyEvent(
            taskId = 20L,
            runEpoch = 1L,
            isDetection = false,
            event = Json.parseToJsonElement("""{"event":"notify","payload":{"code":"CEDropped"}}""").jsonObject,
        )
        assertEquals(2, store.currentStatus().ceDrops)
        assertTrue(store.currentStatus().seenUnifiedConsumption)

        // Legacy run WITHOUT prior `resourceConsumption` still increments CEDropped by +1.
        store.beginRun(taskId = 21L, runEpoch = 2L, parameter = """{"mode":"Battle","server":"Cn"}""")
        store.applyEvent(
            taskId = 21L,
            runEpoch = 2L,
            isDetection = false,
            event = Json.parseToJsonElement("""{"event":"notify","payload":{"code":"CEDropped"}}""").jsonObject,
        )
        assertEquals(1, store.currentStatus().ceDrops)

        // 2. Non-Battle FP run finishing with `status="attention"` and NO `mode` field in `finished.payload`
        // must preserve `outcome.mode == "FP"` (never overwritten by `activePhase == "attention"`!).
        store.beginRun(taskId = 22L, runEpoch = 3L, parameter = """{"mode":"FP","server":"Jp"}""")
        store.applyEvent(
            taskId = 22L,
            runEpoch = 3L,
            isDetection = false,
            event = Json.parseToJsonElement("""{"event":"started","runId":"run-fp-22","payload":{"mode":"FP"}}""").jsonObject,
        )
        store.applyEvent(
            taskId = 22L,
            runEpoch = 3L,
            isDetection = false,
            event = Json.parseToJsonElement(
                """{"event":"finished","runId":"run-fp-22","payload":{"status":"attention","reason":"inventory_full"}}""",
            ).jsonObject,
        )
        store.finishRun(taskId = 22L, runEpoch = 3L, isDetection = false, fallbackReason = "", fallbackStatus = "", receivedFinishedEvent = true)
        val fpOutcome = store.lastExecutableOutcome()
        assertNotNull(fpOutcome)
        assertEquals("FP", fpOutcome!!.mode)
        assertEquals("attention", fpOutcome.status)
        assertEquals("inventory_full", fpOutcome.reason)
        assertTrue(fpOutcome.abnormal)

        // 3. Non-Battle Lottery fallback exit without `finished` event must preserve `outcome.mode == "Lottery"`.
        store.beginRun(taskId = 23L, runEpoch = 4L, parameter = """{"mode":"Lottery","server":"En"}""")
        store.finishRun(
            taskId = 23L,
            runEpoch = 4L,
            isDetection = false,
            fallbackReason = "execution_error",
            fallbackStatus = "failed",
            receivedFinishedEvent = false,
        )
        val lotteryOutcome = store.lastExecutableOutcome()
        assertNotNull(lotteryOutcome)
        assertEquals("Lottery", lotteryOutcome!!.mode)
        assertEquals("failed", lotteryOutcome.status)
        assertTrue(lotteryOutcome.abnormal)
    }
}
