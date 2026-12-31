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
                "close": "关闭",
                "openApp": "打开 FGAA",
                "detecting": "正在识别当前页面…",
                "resetLimits": "重置限制",
                "noPresets": "请先配置任务",
                "noMatchingConfig": "没有匹配的配置",
                "startFailedTitle": "启动失败",
                "configChanged": "配置已更新",
                "launchFailedDetail": "启动异常",
                "invalidNumber": "请输入 %1${'$'}d 到 %2${'$'}d 之间的整数。",
                "decreaseField": "减少 %1${'$'}s",
                "increaseField": "增加 %1${'$'}s",
                "clearSearch": "清空搜索",
                "unsupportedMode": "暂不支持该页",
                "serverMismatchTitle": "区服不一致",
                "serverMismatchWarning": "预设为 %1${'$'}s，前台为 %2${'$'}s",
                "serverMismatchConfirm": "确认跨区服启动",
                "sqConfirmTitle": "确认使用圣晶石",
                "sqConfirmWarning": "将消耗圣晶石恢复体力",
                "sqConfirmAction": "确认消耗圣晶石",
                "noSavedPresets": "暂无预设任务",
                "preparing": "准备中…",
                "serverChangedError": "前台区服已切换，请重开悬浮窗",
                "foregroundLostError": "游戏已切离前台，请返回游戏后重试",
                "capsuleResume": "继续",
                "capsuleStopAfterRun": "局后停",
                "capsuleStop": "停止",
                "capsuleOpenApp": "主界面",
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
                "stop": "停止",
                "stopAfterRun": "本局结束后停止",
                "cancelStopAfterRun": "取消局后停止",
                "stopAfterRunArmed": "本局后停",
                "runsLabel": "局数",
                "refillsLabel": "吃果",
                "ceDropsLabel": "掉礼装",
                "remoteConnected": "PC 远程连接中",
                "remoteRoleObserver": "只读",
                "remoteRoleTuner": "可调参",
                "remoteRoleOperator": "可控制",
                "remoteDisconnectDesc": "点击断开",
                "dragControls": "拖动运行控制",
                "searchPlaceholder": "搜索配置…",
                "noSearchResults": "没有匹配的配置",
                "battleConfigs": "战斗配置",
                "utilityModes": "其他工具",
                "recentTag": "最近",
                "lastStopNotice": "上次停止",
                "backToLauncher": "返回",
                "detectedPrefix": "已识别",
                "rescanPage": "重测",
                "noExtraOptionsHint": "当前模式无需额外参数，点击开始即可运行。",
                "moreConditions": "更多条件",
                "otherToolsEntry": "其他工具（抽池/领礼物等）",
                "refillShortLabels": {
                  "none": "不吃",
                  "Copper": "赤铜",
                  "Bronze": "青铜",
                  "Silver": "银果",
                  "Gold": "金果",
                  "SQ": "圣晶石"
                },
                "activePhases": {
                  "battle": "战斗中",
                  "support": "选助战",
                  "navigation": "定位关卡",
                  "ap_regen": "等待回体",
                  "attention": "待处理",
                  "next_run_ready": "准备下一局"
                },
                "servers": {
                  "Cn": "国服",
                  "Tw": "台服",
                  "Jp": "日服",
                  "Jp BFGO": "日服 BFGO",
                  "En": "国际服",
                  "En BFGO": "国际服 BFGO",
                  "Kr": "韩服"
                },
                "modes": {
                  "Battle": "刷本",
                  "FP": "友情点召唤",
                  "Lottery": "无限池",
                  "PresentBox": "领取礼物",
                  "CEBomb": "礼装搓丸子",
                  "ServantLevel": "从者升级",
                  "SupportImageMaker": "制作助战匹配图",
                  "Navigate": "定位关卡",
                  "StartGame": "开始游戏"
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
        assertEquals("开始 · 10 局", parsed.strings.formatStartWithRuns(10))
        // O-P2-3: Remote pill formatting, colloquial labels, search empty state, and dragControls sync
        assertEquals("PC 远程连接中 · 可调参", parsed.strings.formatRemoteConnected("tuner"))
        assertEquals("PC 远程连接中 · 只读", parsed.strings.formatRemoteConnected("observer"))
        assertEquals("PC 远程连接中 · 可控制", parsed.strings.formatRemoteConnected("operator"))
        assertEquals("PC 远程连接中", parsed.strings.formatRemoteConnected(""))
        assertEquals("拖动运行控制", parsed.strings.dragControls)
        assertEquals("没有匹配的配置", parsed.strings.noSearchResults)
        assertEquals("吃果", parsed.strings.refillsLabel)
        assertEquals("掉礼装", parsed.strings.ceDropsLabel)
        assertEquals("礼装搓丸子", parsed.strings.modeDisplayName("CEBomb"))
        assertEquals("无限池", parsed.strings.modeDisplayName("Lottery"))
        assertEquals("预设为 国服，前台为 日服", parsed.strings.formatServerMismatchWarning("国服", "日服"))
        assertEquals("背包已满", parsed.strings.localizeStopReason("inventory_full"))
        assertEquals("体力已耗尽", parsed.strings.localizeStopReason("AP_EXHAUSTED"))
        assertEquals("Custom fallback detail", parsed.strings.localizeStopReason("unknown_code", "Custom fallback detail"))
        assertEquals("更多条件", parsed.strings.moreConditions)
        assertEquals("其他工具（抽池/领礼物等）", parsed.strings.otherToolsEntry)
        assertEquals("不吃", parsed.strings.refillShortLabel("none"))
        assertEquals("赤铜", parsed.strings.refillShortLabel("Copper"))
        assertEquals("青铜", parsed.strings.refillShortLabel("Bronze"))
        assertEquals("银果", parsed.strings.refillShortLabel("Silver"))
        assertEquals("金果", parsed.strings.refillShortLabel("Gold"))
        assertEquals("圣晶石", parsed.strings.refillShortLabel("SQ"))
        assertEquals("CustomFallback", parsed.strings.refillShortLabel("UnknownApple", "CustomFallback"))
        // O-P1-2 / O-P1-3 / O-P1-4 / O-P1-5 fields
        assertEquals("确认跨区服启动", parsed.strings.serverMismatchConfirm)
        assertEquals("确认消耗圣晶石", parsed.strings.sqConfirmAction)
        assertEquals("暂无预设任务", parsed.strings.noSavedPresets)
        assertEquals("准备中…", parsed.strings.preparing)
        assertEquals("前台区服已切换，请重开悬浮窗", parsed.strings.serverChangedError)
        assertEquals("游戏已切离前台，请返回游戏后重试", parsed.strings.foregroundLostError)
        assertEquals("暂不支持该页", parsed.strings.unsupportedMode)
        assertEquals("继续", parsed.strings.capsuleResume)
        assertEquals("局后停", parsed.strings.capsuleStopAfterRun)
        assertEquals("停止", parsed.strings.capsuleStop)
        assertEquals("主界面", parsed.strings.capsuleOpenApp)
        assertEquals("战斗中", parsed.strings.phaseDisplayName("battle"))
        assertEquals("选助战", parsed.strings.phaseDisplayName("support"))
        assertEquals("定位关卡", parsed.strings.phaseDisplayName("navigation"))
        assertEquals("等待回体", parsed.strings.phaseDisplayName("ap_regen"))
        assertEquals("等待回体", parsed.strings.phaseDisplayName("AP_REGEN"))
        assertEquals("待处理", parsed.strings.phaseDisplayName("attention"))
        assertEquals("准备下一局", parsed.strings.phaseDisplayName("NEXT_RUN_READY"))
        assertEquals("准备下一局", parsed.strings.phaseDisplayName("NEXT_RUN_COMMITTED"))
        assertEquals("友情点召唤", parsed.strings.phaseDisplayName("FP"))
    }

    @Test
    fun pausedCapsuleStatusFormatterLocalizesFirstRunActivePhasesAndNeverLeaksSnakeCaseCodes() {
        val zhStrings = OverlayStrings(
            runsLabel = "局数",
            refillsLabel = "补体",
            ceDropsLabel = "礼装",
            stopAfterRunArmed = "本局后停",
            stopAfterRunPending = "正在应用本局后停…",
            activePhases = mapOf(
                "battle" to "战斗中",
                "support" to "选助战",
                "navigation" to "定位关卡",
                "ap_regen" to "等待回体",
                "attention" to "待处理",
                "next_run_ready" to "准备下一局",
            ),
            modes = mapOf(
                "Battle" to "刷本",
                "FP" to "友情点召唤",
                "Lottery" to "无限池",
            ),
        )

        // O-P1-4: First run (completedRuns == 0) must localize lowercase/snake_case activePhase values
        assertEquals(
            "等待回体",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "ap_regen", isBattleMode = true),
            ),
        )
        assertEquals(
            "战斗中",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "battle", isBattleMode = true),
            ),
        )
        assertEquals(
            "选助战",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "support", isBattleMode = true),
            ),
        )
        assertEquals(
            "定位关卡",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "navigation", isBattleMode = true),
            ),
        )
        assertEquals(
            "待处理",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "attention", isBattleMode = true),
            ),
        )
        assertEquals(
            "准备下一局",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "NEXT_RUN_COMMITTED", isBattleMode = true),
            ),
        )
        assertEquals(
            "友情点召唤",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(completedRuns = 0, activePhase = "FP", isBattleMode = false),
            ),
        )

        // Idle/paused/running hidden states return null
        for (hidden in listOf("idle", "paused", "running", "PAUSED", "")) {
            assertNull(
                "Phase '$hidden' should return null",
                RunControlsStatusFormatter.formatPausedStatusSummary(
                    zhStrings,
                    OverlayLiveStatus(completedRuns = 0, activePhase = hidden),
                ),
            )
        }

        // Once runs/refills/stopAfterRun exist, counters take priority
        assertEquals(
            "局数 3 · 补体 1 · 本局后停",
            RunControlsStatusFormatter.formatPausedStatusSummary(
                zhStrings,
                OverlayLiveStatus(
                    completedRuns = 3,
                    refills = 1,
                    stopAfterRun = true,
                    stopAfterRunState = StopAfterRunState.APPLIED,
                    activePhase = "battle",
                    isBattleMode = true,
                ),
            ),
        )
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

        // O-P2-3: Legacy cached payloads still containing cleaned deprecated fields parse cleanly without error
        val withDeprecated = """
            {
              "dark": true,
              "language": "zh-CN",
              "strings": {
                "start": "开始",
                "dragControls": "拖动运行控制",
                "cancel": "取消",
                "retry": "重试",
                "detectPage": "识别当前页面",
                "cancelDetection": "取消识别",
                "manualChoose": "手动选择功能",
                "chooseConfig": "选择要运行的配置",
                "otherFunctions": "其他功能",
                "serverLabel": "游戏区服",
                "autoDetectedServer": "自动识别",
                "detectionConfirm": "旧确认文案",
                "detectionFailed": "旧识别失败文案",
                "detectedFallback": "默认建议：战斗",
                "quickLaunch": "快速启动"
              }
            }
        """.trimIndent()
        val parsedDeprecated = OverlayAppearance.parseFromJson(withDeprecated, systemDark = false)
        assertEquals("开始", parsedDeprecated.strings.start)
        assertEquals("拖动运行控制", parsedDeprecated.strings.dragControls)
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
