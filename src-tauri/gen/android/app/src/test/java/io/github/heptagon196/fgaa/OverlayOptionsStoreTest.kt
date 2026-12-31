package io.github.heptagon196.fgaa

import io.github.heptagon196.fgaa.overlay.OverlayBattleMoreConditionsPolicy
import io.github.heptagon196.fgaa.overlay.OverlayBattleRefillVisibilityPolicy
import io.github.heptagon196.fgaa.overlay.OverlayCeBombRarityPolicy
import io.github.heptagon196.fgaa.overlay.OverlayConsumptionTracker
import io.github.heptagon196.fgaa.overlay.OverlayEmberFieldLabelPolicy
import io.github.heptagon196.fgaa.overlay.OverlayLotteryEmberVisibilityPolicy
import io.github.heptagon196.fgaa.overlay.OverlayRefillPolicy
import io.github.heptagon196.fgaa.overlay.OverlayRunLimitPolicy
import io.github.heptagon196.fgaa.overlay.OverlayServantAscensionPolicy
import io.github.heptagon196.fgaa.overlay.OverlayTemplateFieldParser
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchState
import io.github.heptagon196.fgaa.overlay.ParsedOverlayField
import io.github.heptagon196.fgaa.overlay.RefillDraftUpdate
import io.github.heptagon196.fgaa.overlay.RunLimitDraftUpdate
import io.github.heptagon196.fgaa.overlay.ServantAscensionMode
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayOptionsStoreTest {
    private class DurableMemoryStorage : OverlayKeyValueStorage {
        private val map = linkedMapOf<String, String>()
        var asyncWrites = 0
        var syncCommits = 0
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String) {
            asyncWrites++
            map[key] = value
        }

        override fun putStringSync(key: String, value: String): Boolean {
            syncCommits++
            map[key] = value
            return true
        }
    }

    private fun battleFields(includeSq: Boolean = true): List<OverlayOptionFieldSpec> {
        val resources = buildList {
            add("none")
            if (includeSq) add("SQ")
            addAll(listOf("Gold", "Silver", "Bronze", "Copper"))
        }
        return listOf(
            OverlayOptionFieldSpec.ChoiceField("refill_resource", "none", resources),
            OverlayOptionFieldSpec.NumberField("refill_count", 0L, 0L, 999L),
            OverlayOptionFieldSpec.BoolField("wait_for_ap_regeneration", false),
            OverlayOptionFieldSpec.BoolField("should_limit_runs", false),
            OverlayOptionFieldSpec.NumberField("limit_runs", 1L, 1L, 999L),
            OverlayOptionFieldSpec.BoolField("should_limit_mats", false),
            OverlayOptionFieldSpec.NumberField("limit_mats", 1L, 1L, 999L),
            OverlayOptionFieldSpec.BoolField("should_limit_ces", false),
            OverlayOptionFieldSpec.NumberField("limit_ces", 1L, 1L, 999L),
        )
    }

    private fun fpFields(): List<OverlayOptionFieldSpec> = listOf(
        OverlayOptionFieldSpec.BoolField("should_fp_limit", false),
        OverlayOptionFieldSpec.NumberField("fp_limit", 1L, 1L, 999L),
    )

    @Test
    fun persistsPerServerAndModeClampsNumbersAndFallsBackWhenSqHidden() {
        val store = OverlayOptionsStore(DurableMemoryStorage())
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "SQ",
                "refill_count" to 1500L, // out of range -> clamped to 999
                "wait_for_ap_regeneration" to true,
                "should_limit_runs" to true,
                "limit_runs" to 0L, // below min -> clamped to 1
                "battle_config" to "should-be-stripped",
                "navigate_quest" to true,
                "launchId" to "should-also-be-stripped",
            ),
        )

        val withSq = store.hydrateForTemplate("Cn", "Battle", battleFields(includeSq = true))
        assertEquals("SQ", withSq["refill_resource"])
        assertEquals(999L, withSq["refill_count"])
        assertEquals(true, withSq["wait_for_ap_regeneration"])
        assertEquals(true, withSq["should_limit_runs"])
        assertEquals(1L, withSq["limit_runs"])
        assertFalse(store.loadRaw("Cn", "Battle").containsKey("battle_config"))
        assertFalse(store.loadRaw("Cn", "Battle").containsKey("navigate_quest"))
        assertFalse(store.loadRaw("Cn", "Battle").containsKey("launchId"))

        val withoutSq = store.hydrateForTemplate("Cn", "Battle", battleFields(includeSq = false))
        assertEquals("none", withoutSq["refill_resource"])

        val jp = store.hydrateForTemplate("Jp", "Battle", battleFields(includeSq = true))
        assertEquals("none", jp["refill_resource"])
        assertEquals(0L, jp["refill_count"])
        assertEquals(false, jp["should_limit_runs"])
    }

    @Test
    fun webViewSameServerAndModeTaskCannotHijackArmedOverlayLaunchId() {
        // Astra P1 #8: WebView task with identical server & mode races between armLaunch and run().
        val storage = DurableMemoryStorage()
        val store = OverlayOptionsStore(storage)
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 10L,
                "should_limit_runs" to true,
                "limit_runs" to 5L,
            ),
            synchronous = true,
        )

        val tracker = OverlayConsumptionTracker()
        tracker.armLaunch(launchId = "ovl-unique-1234", server = "Cn", mode = "Battle")

        // 1. Concurrent WebView queue task (same server/mode, NO launchId) enters run() first -> REJECTED!
        assertFalse(
            tracker.onNativeRunStarted(
                instanceId = "home",
                nativeTaskId = 900L,
                parameter = """{"mode":"Battle","server":"Cn"}""",
            ),
        )
        // 2. Another task with a DIFFERENT launchId -> REJECTED!
        assertFalse(
            tracker.onNativeRunStarted(
                instanceId = "home",
                nativeTaskId = 901L,
                parameter = """{"mode":"Battle","server":"Cn","launchId":"ovl-other-9999"}""",
            ),
        )
        // Armed launch MUST remain intact; events from task 900 must NOT touch store.
        assertEquals("ovl-unique-1234", tracker.armedLaunchId())
        tracker.onEvent(
            instanceId = "home",
            nativeTaskId = 900L,
            event = Json.parseToJsonElement(
                """{"event":"resourceConsumption","payload":{"mode":"Battle","server":"Cn","refills":3,"completedRuns":4,"materials":0,"ceDrops":0,"fpSummons":0}}""",
            ).jsonObject,
            store = store,
        )
        var hydrated = store.hydrateForTemplate("Cn", "Battle", battleFields())
        assertEquals(10L, hydrated["refill_count"])
        assertEquals(5L, hydrated["limit_runs"])

        // 3. Genuine overlay launch with matching launchId starts -> ACCEPTED!
        tracker.bindLaunchedTask(launchId = "ovl-unique-1234", nativeTaskId = 902L, instanceId = "home")
        assertTrue(
            tracker.onNativeRunStarted(
                instanceId = "home",
                nativeTaskId = 902L,
                parameter = """{"mode":"Battle","server":"Cn","launchId":"ovl-unique-1234"}""",
            ),
        )
        assertEquals("ovl-unique-1234", tracker.activeLaunchId())

        // Event from wrong instance or wrong launchId must be ignored
        tracker.onEvent(
            instanceId = "other-instance",
            nativeTaskId = 902L,
            event = Json.parseToJsonElement(
                """{"event":"resourceConsumption","launchId":"ovl-unique-1234","payload":{"mode":"Battle","server":"Cn","refills":1,"completedRuns":1,"materials":0,"ceDrops":0,"fpSummons":0}}""",
            ).jsonObject,
            store = store,
        )
        assertEquals(10L, store.hydrateForTemplate("Cn", "Battle", battleFields())["refill_count"])

        // Genuine matching event decrements accurately
        tracker.onEvent(
            instanceId = "home",
            nativeTaskId = 902L,
            event = Json.parseToJsonElement(
                """{"event":"resourceConsumption","launchId":"ovl-unique-1234","payload":{"mode":"Battle","server":"Cn","refills":1,"completedRuns":2,"materials":0,"ceDrops":0,"fpSummons":0}}""",
            ).jsonObject,
            store = store,
        )
        hydrated = store.hydrateForTemplate("Cn", "Battle", battleFields())
        assertEquals(9L, hydrated["refill_count"])
        assertEquals(3L, hydrated["limit_runs"])
    }

    @Test
    fun trueCrashRecoveryWithoutFinishedEventPreservesLiveRefillsRunsMaterialsMultiCeAndMidRunFp() {
        // Astra P1 #9: TRUE crash recovery — discard tracker WITHOUT emitting `finished` or `onNativeRunEnded`,
        // construct brand-new OverlayOptionsStore over the same persisted storage, and verify synchronous commit()!
        val persistentDisk = DurableMemoryStorage()
        val initialStore = OverlayOptionsStore(persistentDisk)
        initialStore.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 10L,
                "should_limit_runs" to true,
                "limit_runs" to 8L,
                "should_limit_mats" to true,
                "limit_mats" to 15L,
                "should_limit_ces" to true,
                "limit_ces" to 4L,
            ),
            synchronous = true,
        )
        initialStore.saveValues(
            server = "Cn",
            mode = "FP",
            values = mapOf(
                "should_fp_limit" to true,
                "fp_limit" to 20L,
            ),
            synchronous = true,
        )
        val commitsBeforeRun = persistentDisk.syncCommits

        // Simulate Process #1: Battle run consumes 2 apples, 3 runs, 6 materials, and 2 CEs in a SINGLE drop screen!
        run {
            val battleTracker = OverlayConsumptionTracker()
            val launchId = "ovl-battle-crash-test"
            battleTracker.armLaunch(launchId, "Cn", "Battle")
            assertTrue(
                battleTracker.onNativeRunStarted(
                    "home",
                    501L,
                    """{"mode":"Battle","server":"Cn","launchId":"$launchId"}""",
                ),
            )
            // Live apple eaten right at Refill.consume (before run completes!)
            battleTracker.onEvent(
                "home",
                501L,
                Json.parseToJsonElement(
                    """{"event":"resourceConsumption","launchId":"$launchId","payload":{"mode":"Battle","server":"Cn","refills":1,"completedRuns":0,"materials":0,"ceDrops":0,"fpSummons":0}}""",
                ).jsonObject,
                initialStore,
            )
            // Drop screen emits live 6 materials + 2 CEs in one drop, followed by legacy CEDropped notify (must NOT double count!)
            battleTracker.onEvent(
                "home",
                501L,
                Json.parseToJsonElement(
                    """{"event":"resourceConsumption","launchId":"$launchId","payload":{"mode":"Battle","server":"Cn","refills":2,"completedRuns":3,"materials":6,"ceDrops":2,"fpSummons":0}}""",
                ).jsonObject,
                initialStore,
            )
            battleTracker.onEvent(
                "home",
                501L,
                Json.parseToJsonElement("""{"event":"notify","payload":{"code":"CEDropped"}}""").jsonObject,
                initialStore,
            )
            // Duplicate / stale lower cumulative event must be ignored (strictly monotonic)
            battleTracker.onEvent(
                "home",
                501L,
                Json.parseToJsonElement(
                    """{"event":"resourceConsumption","launchId":"$launchId","payload":{"mode":"Battle","server":"Cn","refills":1,"completedRuns":2,"materials":4,"ceDrops":1,"fpSummons":0}}""",
                ).jsonObject,
                initialStore,
            )
            // PROCESS KILLED HERE! Notice: NO `finished` event and NO `onNativeRunEnded`!
        }

        // Simulate Process #2: FP run completes 8 of 20 summons, then process dies abruptly!
        run {
            val fpTracker = OverlayConsumptionTracker()
            val fpLaunchId = "ovl-fp-crash-test"
            fpTracker.armLaunch(fpLaunchId, "Cn", "FP")
            assertTrue(
                fpTracker.onNativeRunStarted(
                    "home",
                    502L,
                    """{"mode":"FP","server":"Cn","launchId":"$fpLaunchId"}""",
                ),
            )
            fpTracker.onEvent(
                "home",
                502L,
                Json.parseToJsonElement(
                    """{"event":"resourceConsumption","launchId":"$fpLaunchId","payload":{"mode":"FP","server":"Cn","refills":0,"completedRuns":0,"materials":0,"ceDrops":0,"fpSummons":8}}""",
                ).jsonObject,
                initialStore,
            )
            // PROCESS KILLED HERE! NO `finished` event!
        }

        // Verify critical consumption writes used synchronous commit() (putStringSync), never async apply().
        assertTrue(
            "Expected synchronous commit() writes for live resource consumption",
            persistentDisk.syncCommits >= commitsBeforeRun + 3,
        )

        // Recover in a brand-new OverlayOptionsStore instance reading only from persisted disk!
        val recoveredStore = OverlayOptionsStore(persistentDisk)
        val recoveredBattle = recoveredStore.hydrateForTemplate("Cn", "Battle", battleFields())
        assertEquals("Gold", recoveredBattle["refill_resource"])
        assertEquals(8L, recoveredBattle["refill_count"]) // 10 - 2
        assertEquals(5L, recoveredBattle["limit_runs"]) // 8 - 3
        assertEquals(true, recoveredBattle["should_limit_runs"])
        assertEquals(9L, recoveredBattle["limit_mats"]) // 15 - 6
        assertEquals(true, recoveredBattle["should_limit_mats"])
        assertEquals(2L, recoveredBattle["limit_ces"]) // 4 - 2 (multi-CE accurate, NOT double-decremented!)
        assertEquals(true, recoveredBattle["should_limit_ces"])

        val recoveredFp = recoveredStore.hydrateForTemplate("Cn", "FP", fpFields())
        assertEquals(true, recoveredFp["should_fp_limit"])
        assertEquals(12L, recoveredFp["fp_limit"]) // 20 - 8 = 12 surviving after mid-run crash/stop!
    }

    @Test
    fun clampsRefillCountAtZeroAndDisablesLimitsWhenRemainingReachesZero() {
        val store = OverlayOptionsStore(DurableMemoryStorage())
        store.saveValues(
            server = "Jp",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "Silver",
                "refill_count" to 2L,
                "should_limit_runs" to true,
                "limit_runs" to 2L,
                "should_limit_mats" to true,
                "limit_mats" to 3L,
                "should_limit_ces" to true,
                "limit_ces" to 1L,
            ),
            synchronous = true,
        )

        val tracker = OverlayConsumptionTracker()
        val launchId = "ovl-jp-clamp"
        tracker.armLaunch(launchId, "Jp", "Battle")
        assertTrue(tracker.onNativeRunStarted("home", 77L, """{"mode":"Battle","server":"Jp","launchId":"$launchId"}"""))

        tracker.onEvent(
            "home",
            77L,
            Json.parseToJsonElement(
                """
                {
                  "event": "finished",
                  "launchId": "$launchId",
                  "payload": {
                    "status": "completed",
                    "reason": "run_limit",
                    "details": {
                      "battle": {
                        "runs": 3,
                        "refills": 5,
                        "ceDrops": 2,
                        "materials": { "Proof": 5 }
                      }
                    }
                  }
                }
                """.trimIndent(),
            ).jsonObject,
            store,
        )
        tracker.onNativeRunEnded("home", 77L)

        val hydrated = store.hydrateForTemplate("Jp", "Battle", battleFields())
        assertEquals("none", hydrated["refill_resource"])
        assertEquals(0L, hydrated["refill_count"])
        val rawPersisted = store.loadRaw("Jp", "Battle")
        assertEquals("none", (rawPersisted["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(0L, (rawPersisted["refill_count"] as? JsonPrimitive)?.longOrNull)
        assertEquals(false, hydrated["should_limit_runs"])
        assertEquals(1L, hydrated["limit_runs"])
        assertEquals(false, hydrated["should_limit_mats"])
        assertEquals(1L, hydrated["limit_mats"])
        assertEquals(false, hydrated["should_limit_ces"])
        assertEquals(1L, hydrated["limit_ces"])
    }

    @Test
    fun midRunFpManualStopAndCompletionBothDecrementAccuratelyWhileIgnoringDetect() {
        val store = OverlayOptionsStore(DurableMemoryStorage())
        store.saveValues(
            server = "En",
            mode = "FP",
            values = mapOf(
                "should_fp_limit" to true,
                "fp_limit" to 20L,
            ),
            synchronous = true,
        )

        val tracker = OverlayConsumptionTracker()
        // Detection task must NOT claim an armed FP launch even if server matches.
        tracker.armLaunch("ovl-fp-1", "En", "FP")
        assertFalse(tracker.onNativeRunStarted("home", 101L, """{"mode":"Detect","server":"En","launchId":"ovl-fp-1"}"""))
        assertTrue(tracker.onNativeRunStarted("home", 102L, """{"mode":"FP","server":"En","launchId":"ovl-fp-1"}"""))

        // User stops manually after 8 summons (finished.reason = "cancelled", NOT "fp_limit"!)
        tracker.onEvent(
            "home",
            102L,
            Json.parseToJsonElement(
                """{"event":"resourceConsumption","launchId":"ovl-fp-1","payload":{"mode":"FP","server":"En","refills":0,"completedRuns":0,"materials":0,"ceDrops":0,"fpSummons":8}}""",
            ).jsonObject,
            store,
        )
        tracker.onEvent(
            "home",
            102L,
            Json.parseToJsonElement(
                """{"event":"finished","launchId":"ovl-fp-1","payload":{"status":"stopped","reason":"cancelled","details":{"count":8}}}""",
            ).jsonObject,
            store,
        )
        tracker.onNativeRunEnded("home", 102L)

        val afterStop = store.hydrateForTemplate("En", "FP", fpFields())
        assertEquals(true, afterStop["should_fp_limit"])
        assertEquals(12L, afterStop["fp_limit"]) // 20 - 8 = 12 (NOT still 20!)

        // Second run finishes remaining 12 -> turns off should_fp_limit and resets fp_limit = 1
        tracker.armLaunch("ovl-fp-2", "En", "FP")
        assertTrue(tracker.onNativeRunStarted("home", 103L, """{"mode":"FP","server":"En","launchId":"ovl-fp-2"}"""))
        tracker.onEvent(
            "home",
            103L,
            Json.parseToJsonElement(
                """{"event":"finished","launchId":"ovl-fp-2","payload":{"status":"completed","reason":"fp_limit","details":{"count":12}}}""",
            ).jsonObject,
            store,
        )
        tracker.onNativeRunEnded("home", 103L)

        val afterFinish = store.hydrateForTemplate("En", "FP", fpFields())
        assertEquals(false, afterFinish["should_fp_limit"])
        assertEquals(1L, afterFinish["fp_limit"])
    }

    @Test
    fun resetBattleLimitsClearsOnlyLimitsWhilePreservingRefillSettings() {
        val store = OverlayOptionsStore(DurableMemoryStorage())
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "Bronze",
                "refill_count" to 8L,
                "should_limit_runs" to true,
                "limit_runs" to 12L,
                "should_limit_mats" to true,
                "limit_mats" to 5L,
            ),
        )

        store.resetBattleLimits("Cn")
        val hydrated = store.hydrateForTemplate("Cn", "Battle", battleFields())
        assertEquals("Bronze", hydrated["refill_resource"])
        assertEquals(8L, hydrated["refill_count"])
        assertEquals(false, hydrated["should_limit_runs"])
        assertEquals(1L, hydrated["limit_runs"])
        assertEquals(false, hydrated["should_limit_mats"])
        assertEquals(1L, hydrated["limit_mats"])
    }

    private class FakeSharedPresetOptionsBridge : SharedPresetOptionsBridge {
        val remote = linkedMapOf<String, String>()
        val loadCalls = mutableListOf<String>()
        val saveCalls = mutableListOf<Pair<String, String>>()
        val consumptionCalls = mutableListOf<Pair<String, String>>()
        var consumptionResponder: ((String, String) -> String?)? = null

        override fun load(presetId: String): String? {
            loadCalls.add(presetId)
            return remote[presetId]
        }

        override fun save(presetId: String, optionsJson: String): Boolean {
            saveCalls.add(presetId to optionsJson)
            remote[presetId] = optionsJson
            return true
        }

        override fun applyConsumption(presetId: String, deltaJson: String): String? {
            consumptionCalls.add(presetId to deltaJson)
            return consumptionResponder?.invoke(presetId, deltaJson)
        }
    }

    @Test
    fun battlePresetsUnderSameServerPersistCompletelyIndependentOptionsAndSeedLegacyReadOnly() {
        val storage = DurableMemoryStorage()
        val store = OverlayOptionsStore(storage)

        assertEquals("opts:Cn|Battle|preset-a", OverlayOptionsStore.storageKey("Cn", "Battle", "preset-a"))
        assertEquals("opts:Cn|Battle", OverlayOptionsStore.storageKey("Cn", "Battle", null))
        assertEquals("opts:Cn|Battle", OverlayOptionsStore.storageKey("Cn", "Battle", "   "))
        assertEquals("opts:Cn|FP", OverlayOptionsStore.storageKey("Cn", "FP", "preset-a"))

        // Legacy server-level Battle entry seeds an uninitialized preset on first read without mutating legacy or others.
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf(
                "refill_resource" to "Copper",
                "refill_count" to 3L,
                "should_limit_runs" to true,
                "limit_runs" to 4L,
            ),
        )
        val seededA = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-a")
        assertEquals("Copper", seededA["refill_resource"])
        assertEquals(3L, seededA["refill_count"])
        assertEquals(4L, seededA["limit_runs"])

        // Persist independent options for preset-a and preset-b under the same server ("Cn/Battle").
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-a",
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 12L,
                "wait_for_ap_regeneration" to true,
                "should_limit_runs" to true,
                "limit_runs" to 20L,
                "should_limit_mats" to true,
                "limit_mats" to 6L,
                "should_limit_ces" to false,
                "limit_ces" to 1L,
                "navigate_quest" to true,
            ),
        )
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-b",
            values = mapOf(
                "refill_resource" to "Silver",
                "refill_count" to 5L,
                "wait_for_ap_regeneration" to false,
                "should_limit_runs" to true,
                "limit_runs" to 7L,
                "should_limit_mats" to false,
                "limit_mats" to 1L,
                "should_limit_ces" to true,
                "limit_ces" to 3L,
                "navigate_quest" to false,
            ),
        )

        val hydratedA = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-a")
        assertEquals("Gold", hydratedA["refill_resource"])
        assertEquals(12L, hydratedA["refill_count"])
        assertEquals(true, hydratedA["wait_for_ap_regeneration"])
        assertEquals(true, hydratedA["should_limit_runs"])
        assertEquals(20L, hydratedA["limit_runs"])
        assertEquals(true, hydratedA["should_limit_mats"])
        assertEquals(6L, hydratedA["limit_mats"])
        assertEquals(false, hydratedA["should_limit_ces"])
        assertEquals(1L, hydratedA["limit_ces"])
        assertEquals(
            true,
            (store.loadRaw("Cn", "Battle", presetId = "preset-a")["navigate_quest"] as? JsonPrimitive)?.booleanOrNull,
        )

        val hydratedB = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-b")
        assertEquals("Silver", hydratedB["refill_resource"])
        assertEquals(5L, hydratedB["refill_count"])
        assertEquals(false, hydratedB["wait_for_ap_regeneration"])
        assertEquals(true, hydratedB["should_limit_runs"])
        assertEquals(7L, hydratedB["limit_runs"])
        assertEquals(false, hydratedB["should_limit_mats"])
        assertEquals(1L, hydratedB["limit_mats"])
        assertEquals(true, hydratedB["should_limit_ces"])
        assertEquals(3L, hydratedB["limit_ces"])
        assertEquals(
            false,
            (store.loadRaw("Cn", "Battle", presetId = "preset-b")["navigate_quest"] as? JsonPrimitive)?.booleanOrNull,
        )

        // Legacy key remained completely untouched.
        val legacyAfter = store.hydrateForTemplate("Cn", "Battle", battleFields())
        assertEquals("Copper", legacyAfter["refill_resource"])
        assertEquals(3L, legacyAfter["refill_count"])
    }

    @Test
    fun hydratePrefersFreshSharedBridgeUpdatesIncludingCamelCaseAndFallsBackToLocalWhenUnavailable() {
        val storage = DurableMemoryStorage()
        val bridge = FakeSharedPresetOptionsBridge()
        val store = OverlayOptionsStore(storage, sharedBridge = bridge)

        // Local has older saved values for preset-a.
        storage.putString(
            OverlayOptionsStore.storageKey("Cn", "Battle", "preset-a"),
            """{"refill_resource":"Copper","refill_count":1,"should_limit_runs":false,"limit_runs":1}""",
        )

        // External Agent updated preset-a in Rust using camelCase keys.
        bridge.remote["preset-a"] = """
            {
              "refillResource": "Bronze",
              "refillCount": 9,
              "waitForApRegeneration": true,
              "shouldLimitRuns": true,
              "limitRuns": 15,
              "shouldLimitMats": true,
              "limitMats": 4,
              "shouldLimitCes": true,
              "limitCes": 2,
              "navigateQuest": true
            }
        """.trimIndent()

        val hydratedFromAgent = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-a")
        assertEquals(listOf("preset-a"), bridge.loadCalls)
        assertEquals("Bronze", hydratedFromAgent["refill_resource"])
        assertEquals(9L, hydratedFromAgent["refill_count"])
        assertEquals(true, hydratedFromAgent["wait_for_ap_regeneration"])
        assertEquals(true, hydratedFromAgent["should_limit_runs"])
        assertEquals(15L, hydratedFromAgent["limit_runs"])
        assertEquals(true, hydratedFromAgent["should_limit_mats"])
        assertEquals(4L, hydratedFromAgent["limit_mats"])
        assertEquals(true, hydratedFromAgent["should_limit_ces"])
        assertEquals(2L, hydratedFromAgent["limit_ces"])

        // When bridge returns null for another preset, hydrate falls back cleanly to local storage.
        storage.putString(
            OverlayOptionsStore.storageKey("Cn", "Battle", "preset-local"),
            """{"refill_resource":"Gold","refill_count":6,"should_limit_runs":true,"limit_runs":8}""",
        )
        val hydratedFallback = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-local")
        assertEquals("Gold", hydratedFallback["refill_resource"])
        assertEquals(6L, hydratedFallback["refill_count"])
        assertEquals(true, hydratedFallback["should_limit_runs"])
        assertEquals(8L, hydratedFallback["limit_runs"])
    }

    @Test
    fun saveValuesMirrorsCanonicalSnakeCaseJsonToSharedBridgeOnlyForBattlePresets() {
        val storage = DurableMemoryStorage()
        val bridge = FakeSharedPresetOptionsBridge()
        val store = OverlayOptionsStore(storage, sharedBridge = bridge)

        // Seed navigate_quest from external Agent so overlay save preserves it.
        bridge.remote["preset-sync"] = """{"navigate_quest":true}"""

        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-sync",
            synchronous = true,
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 8L,
                "wait_for_ap_regeneration" to true,
                "should_limit_runs" to true,
                "limit_runs" to 10L,
                "should_limit_mats" to false,
                "limit_mats" to 1L,
                "should_limit_ces" to true,
                "limit_ces" to 2L,
                "battle_config" to "must-be-stripped",
                "launchId" to "must-be-stripped",
            ),
        )

        assertEquals(1, bridge.saveCalls.size)
        val (savedPresetId, savedJson) = bridge.saveCalls.single()
        assertEquals("preset-sync", savedPresetId)
        val parsed = Json.parseToJsonElement(savedJson).jsonObject
        assertEquals("Gold", (parsed["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(8L, (parsed["refill_count"] as? JsonPrimitive)?.longOrNull)
        assertEquals(true, (parsed["wait_for_ap_regeneration"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(true, (parsed["should_limit_runs"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(10L, (parsed["limit_runs"] as? JsonPrimitive)?.longOrNull)
        assertEquals(false, (parsed["should_limit_mats"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(1L, (parsed["limit_mats"] as? JsonPrimitive)?.longOrNull)
        assertEquals(true, (parsed["should_limit_ces"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(2L, (parsed["limit_ces"] as? JsonPrimitive)?.longOrNull)
        assertEquals(true, (parsed["navigate_quest"] as? JsonPrimitive)?.booleanOrNull)
        assertFalse(parsed.containsKey("battle_config"))
        assertFalse(parsed.containsKey("launchId"))

        // Non-Battle mode must NOT call shared Battle preset bridge.
        store.saveValues(
            server = "Cn",
            mode = "FP",
            presetId = "preset-sync",
            values = mapOf("should_fp_limit" to true, "fp_limit" to 10L),
        )
        assertEquals(1, bridge.saveCalls.size)
    }

    @Test
    fun applyConsumptionDeltaDecrementsOnlyLaunchedPresetAndMirrorsDeltaToSharedBridge() {
        val storage = DurableMemoryStorage()
        val bridge = FakeSharedPresetOptionsBridge()
        val store = OverlayOptionsStore(storage, sharedBridge = bridge)

        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-a",
            synchronous = true,
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 10L,
                "should_limit_runs" to true,
                "limit_runs" to 3L,
                "should_limit_mats" to true,
                "limit_mats" to 8L,
                "should_limit_ces" to true,
                "limit_ces" to 2L,
            ),
        )
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-b",
            synchronous = true,
            values = mapOf(
                "refill_resource" to "Silver",
                "refill_count" to 9L,
                "should_limit_runs" to true,
                "limit_runs" to 12L,
                "should_limit_mats" to true,
                "limit_mats" to 6L,
                "should_limit_ces" to true,
                "limit_ces" to 4L,
            ),
        )

        // Simulate realistic Rust bridge responder returning null (so local synchronous commit is verified)
        // and inspect exact deltaJson sent to Rust.
        val commitsBefore = storage.syncCommits
        val tracker = OverlayConsumptionTracker()
        val launchId = "ovl-preset-a-run"
        tracker.armLaunch(launchId = launchId, server = "Cn", mode = "Battle", presetId = "preset-a")
        assertTrue(
            tracker.onNativeRunStarted(
                instanceId = "home",
                nativeTaskId = 701L,
                parameter = """{"mode":"Battle","server":"Cn","launchId":"$launchId","launcher":{"battle_config":"preset-a"}}""",
            ),
        )

        tracker.onEvent(
            instanceId = "home",
            nativeTaskId = 701L,
            event = Json.parseToJsonElement(
                """{"event":"resourceConsumption","launchId":"$launchId","payload":{"mode":"Battle","server":"Cn","refills":2,"completedRuns":3,"materials":5,"ceDrops":1,"fpSummons":0}}""",
            ).jsonObject,
            store = store,
        )
        tracker.onNativeRunEnded("home", 701L)

        // Synchronous commit happened locally for preset-a.
        assertTrue(storage.syncCommits > commitsBefore)
        val rawA = store.loadRaw("Cn", "Battle", presetId = "preset-a")
        assertEquals("Gold", (rawA["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(8L, (rawA["refill_count"] as? JsonPrimitive)?.longOrNull) // 10 - 2
        assertEquals(false, (rawA["should_limit_runs"] as? JsonPrimitive)?.booleanOrNull) // 3 - 3 <= 0 -> disabled
        assertEquals(1L, (rawA["limit_runs"] as? JsonPrimitive)?.longOrNull) // reset to 1
        assertEquals(true, (rawA["should_limit_mats"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(3L, (rawA["limit_mats"] as? JsonPrimitive)?.longOrNull) // 8 - 5
        assertEquals(true, (rawA["should_limit_ces"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(1L, (rawA["limit_ces"] as? JsonPrimitive)?.longOrNull) // 2 - 1

        // Bridge received exact consumption delta ONLY for preset-a.
        assertEquals(1, bridge.consumptionCalls.size)
        val (deltaPresetId, deltaJson) = bridge.consumptionCalls.single()
        assertEquals("preset-a", deltaPresetId)
        val parsedDelta = Json.parseToJsonElement(deltaJson).jsonObject
        assertEquals(2, (parsedDelta["refills"] as? JsonPrimitive)?.intOrNull)
        assertEquals(3, (parsedDelta["runs"] as? JsonPrimitive)?.intOrNull)
        assertEquals(5, (parsedDelta["materials"] as? JsonPrimitive)?.intOrNull)
        assertEquals(1, (parsedDelta["ceDrops"] as? JsonPrimitive)?.intOrNull)

        // preset-b MUST remain completely untouched!
        val rawB = store.loadRaw("Cn", "Battle", presetId = "preset-b")
        assertEquals("Silver", (rawB["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(9L, (rawB["refill_count"] as? JsonPrimitive)?.longOrNull)
        assertEquals(true, (rawB["should_limit_runs"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals(12L, (rawB["limit_runs"] as? JsonPrimitive)?.longOrNull)
        assertEquals(6L, (rawB["limit_mats"] as? JsonPrimitive)?.longOrNull)
        assertEquals(4L, (rawB["limit_ces"] as? JsonPrimitive)?.longOrNull)
    }

    @Test
    fun extractBattlePresetIdAndWorkbenchStateIsolatePerBattleConfigDrafts() {
        assertEquals("lb2", CurrentPageLauncher.extractBattlePresetId("Cn/Battle/lb2", "Cn", "Battle"))
        assertEquals("jp-sq-hidden", CurrentPageLauncher.extractBattlePresetId("Jp BFGO/Battle/jp-sq-hidden", "Jp BFGO", "Battle"))
        assertEquals("raw-preset-id", CurrentPageLauncher.extractBattlePresetId("raw-preset-id", "Cn", "Battle"))
        assertNull(CurrentPageLauncher.extractBattlePresetId("Cn/FP/default", "Cn", "FP"))

        val state = OverlayWorkbenchState()
        val strings = OverlayStrings(start = "开始", startWithRuns = "开始 · %1\$d 局")
        state.syncServer(nextResolvedServer = "Cn", nextForegroundServer = "Cn")

        state.draftFor(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-a",
            hydratedBaseline = mapOf("refill_resource" to "Gold", "should_limit_runs" to true, "limit_runs" to 5L),
        )
        state.draftFor(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-b",
            hydratedBaseline = mapOf("refill_resource" to "Silver", "should_limit_runs" to true, "limit_runs" to 12L),
        )

        assertEquals("开始 · 5 局", state.formatStartButtonLabel(strings, "Cn", "Battle", presetId = "preset-a"))
        assertEquals("开始 · 12 局", state.formatStartButtonLabel(strings, "Cn", "Battle", presetId = "preset-b"))

        state.updateDraftField("Cn", "Battle", "refill_resource", "SQ", presetId = "preset-a")
        assertTrue(state.requiresSqConfirmation("Cn", "Battle", presetId = "preset-a"))
        assertFalse(state.requiresSqConfirmation("Cn", "Battle", presetId = "preset-b"))
        assertFalse(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true, presetId = "preset-a"))
        assertTrue(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true, presetId = "preset-b"))
    }

    private fun servantLevelFields(): List<OverlayOptionFieldSpec> = listOf(
        OverlayOptionFieldSpec.BoolField("level_redirect_servant_ascension", false),
        OverlayOptionFieldSpec.BoolField("level_perform_servant_ascension", false),
        OverlayOptionFieldSpec.BoolField("level_redirect_servant_grail", false),
    )

    @Test
    fun applyConsumptionResetsRefillResourceToNoneThroughSharedBridgeWhenExhausted() {
        val storage = DurableMemoryStorage()
        val bridge = FakeSharedPresetOptionsBridge()
        val store = OverlayOptionsStore(storage, sharedBridge = bridge)

        store.saveValues(
            server = "Cn",
            mode = "Battle",
            presetId = "preset-exhaust",
            synchronous = true,
            values = mapOf(
                "refill_resource" to "Gold",
                "refill_count" to 2L,
                "should_limit_runs" to true,
                "limit_runs" to 5L,
            ),
        )
        val savesBefore = bridge.saveCalls.size

        // Simulate Rust bridge apply_delta returning refill_count=0 while still keeping "Gold"
        bridge.consumptionResponder = { _, _ ->
            """{"refill_resource":"Gold","refill_count":0,"wait_for_ap_regeneration":false,"should_limit_runs":true,"limit_runs":3,"should_limit_mats":false,"limit_mats":1,"should_limit_ces":false,"limit_ces":1,"navigate_quest":false}"""
        }

        val changed = store.applyConsumption(
            server = "Cn",
            mode = "Battle",
            delta = OverlayConsumptionDelta(refills = 2, runs = 2),
            presetId = "preset-exhaust",
        )
        assertTrue(changed)

        val rawLocal = store.loadRaw("Cn", "Battle", presetId = "preset-exhaust")
        assertEquals("none", (rawLocal["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(0L, (rawLocal["refill_count"] as? JsonPrimitive)?.longOrNull)

        // Mirrored back to Rust bridge so subsequent bridge.load() also observes "none"
        assertEquals(savesBefore + 1, bridge.saveCalls.size)
        val mirrored = Json.parseToJsonElement(bridge.saveCalls.last().second).jsonObject
        assertEquals("none", (mirrored["refill_resource"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(0L, (mirrored["refill_count"] as? JsonPrimitive)?.longOrNull)

        val hydrated = store.hydrateForTemplate("Cn", "Battle", battleFields(), presetId = "preset-exhaust")
        assertEquals("none", hydrated["refill_resource"])
        assertEquals(0L, hydrated["refill_count"])
    }

    @Test
    fun hydrateNormalizesLegacyZeroRefillAndContradictoryServantAscensionBooleans() {
        val storage = DurableMemoryStorage()
        val store = OverlayOptionsStore(storage)

        // Legacy persisted apple with 0 refills (e.g. from pre-fix build) heals to "none"
        store.saveValues(
            server = "Cn",
            mode = "Battle",
            values = mapOf("refill_resource" to "SQ", "refill_count" to 0L),
        )
        val hydratedBattle = store.hydrateForTemplate("Cn", "Battle", battleFields(includeSq = true))
        assertEquals("none", hydratedBattle["refill_resource"])
        assertEquals(0L, hydratedBattle["refill_count"])

        // Legacy persisted "none" with non-zero count heals to 0
        store.saveValues(
            server = "Jp",
            mode = "Battle",
            values = mapOf("refill_resource" to "none", "refill_count" to 6L),
        )
        val hydratedJp = store.hydrateForTemplate("Jp", "Battle", battleFields(includeSq = true))
        assertEquals("none", hydratedJp["refill_resource"])
        assertEquals(0L, hydratedJp["refill_count"])

        // Legacy ServantLevel with perform=true while redirect=false normalizes to perform=false
        store.saveValues(
            server = "Cn",
            mode = "ServantLevel",
            values = mapOf(
                "level_redirect_servant_ascension" to false,
                "level_perform_servant_ascension" to true,
                "level_redirect_servant_grail" to true,
            ),
        )
        val hydratedServant = store.hydrateForTemplate("Cn", "ServantLevel", servantLevelFields())
        assertEquals(false, hydratedServant["level_redirect_servant_ascension"])
        assertEquals(false, hydratedServant["level_perform_servant_ascension"])
        assertEquals(true, hydratedServant["level_redirect_servant_grail"])
    }

    @Test
    fun overlayRefillPolicyPreventsZeroTrapAndContradictorySqLock() {
        val allowed = listOf("none", "Copper", "Bronze", "Silver", "Gold", "SQ")

        // Selecting an apple from none (0) automatically bumps count to 1
        assertEquals(
            RefillDraftUpdate("Gold", 1L),
            OverlayRefillPolicy.onResourceSelected("none", "Gold", 0L, hasNoneChoice = true, minCount = 0L, maxCount = 999L),
        )
        // Switching directly between apples preserves positive count
        assertEquals(
            RefillDraftUpdate("Silver", 5L),
            OverlayRefillPolicy.onResourceSelected("Gold", "Silver", 5L, hasNoneChoice = true, minCount = 0L, maxCount = 999L),
        )
        // Clicking the active apple again (or none) resets to ("none", 0)
        assertEquals(
            RefillDraftUpdate("none", 0L),
            OverlayRefillPolicy.onResourceSelected("Silver", "Silver", 5L, hasNoneChoice = true, minCount = 0L, maxCount = 999L),
        )
        assertEquals(
            RefillDraftUpdate("none", 0L),
            OverlayRefillPolicy.onResourceSelected("Silver", "none", 5L, hasNoneChoice = true, minCount = 0L, maxCount = 999L),
        )
        // Decrementing count to 0 while SQ is selected auto-switches to "none" and unlocks Start!
        val state = OverlayWorkbenchState()
        state.syncServer("Cn", "Cn")
        state.draftFor("Cn", "Battle", mapOf("refill_resource" to "none", "refill_count" to 0L), presetId = "p1")

        val pickedSq = OverlayRefillPolicy.onResourceSelected("none", "SQ", 0L, hasNoneChoice = true, minCount = 0L, maxCount = 999L)
        assertEquals(RefillDraftUpdate("SQ", 1L), pickedSq)
        state.updateDraftField("Cn", "Battle", "refill_resource", pickedSq.refillResource, presetId = "p1")
        state.updateDraftField("Cn", "Battle", "refill_count", pickedSq.refillCount, presetId = "p1")
        assertTrue(state.requiresSqConfirmation("Cn", "Battle", presetId = "p1"))
        assertFalse(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true, presetId = "p1"))

        val decremented = OverlayRefillPolicy.onCountChanged("SQ", 0L, hasNoneChoice = true, minCount = 0L, maxCount = 999L)
        assertEquals(RefillDraftUpdate("none", 0L), decremented)
        state.updateDraftField("Cn", "Battle", "refill_count", decremented.refillCount, presetId = "p1")
        state.updateDraftField("Cn", "Battle", "refill_resource", decremented.refillResource, presetId = "p1")
        assertFalse(state.isSqSelected("Cn", "Battle", presetId = "p1"))
        assertFalse(state.requiresSqConfirmation("Cn", "Battle", presetId = "p1"))
        assertTrue(state.canStartCurrentPage("Cn", "Battle", hasSelectedTemplate = true, presetId = "p1"))

        // Initial normalization heals ("SQ", 0) -> ("none", 0)
        assertEquals(
            RefillDraftUpdate("none", 0L),
            OverlayRefillPolicy.normalizeInitial("SQ", 0L, allowed, minCount = 0L, maxCount = 999L),
        )
    }

    @Test
    fun overlayServantAscensionPolicyMapsThreeWayModesToLegacyProtocolBooleansAndParsesUiMetadata() {
        assertEquals(ServantAscensionMode.NONE, OverlayServantAscensionPolicy.modeFromBooleans(redirect = false, perform = false))
        assertEquals(ServantAscensionMode.REDIRECT, OverlayServantAscensionPolicy.modeFromBooleans(redirect = true, perform = false))
        assertEquals(ServantAscensionMode.PERFORM, OverlayServantAscensionPolicy.modeFromBooleans(redirect = true, perform = true))
        // Legacy contradictory (false, true) maps to NONE to match AutoServantLevel.kt:186-200
        assertEquals(ServantAscensionMode.NONE, OverlayServantAscensionPolicy.modeFromBooleans(redirect = false, perform = true))

        assertEquals(false to false, OverlayServantAscensionPolicy.booleansForMode(ServantAscensionMode.NONE))
        assertEquals(true to false, OverlayServantAscensionPolicy.booleansForMode(ServantAscensionMode.REDIRECT))
        assertEquals(true to true, OverlayServantAscensionPolicy.booleansForMode(ServantAscensionMode.PERFORM))

        val state = OverlayWorkbenchState()
        state.syncServer("Cn", "Cn")
        val draft = state.draftFor(
            server = "Cn",
            mode = "ServantLevel",
            hydratedBaseline = mapOf(
                OverlayServantAscensionPolicy.KEY_REDIRECT to false,
                OverlayServantAscensionPolicy.KEY_PERFORM to false,
                "level_redirect_servant_grail" to true,
            ),
        )
        OverlayServantAscensionPolicy.applyModeToDraft(state, "Cn", "ServantLevel", ServantAscensionMode.PERFORM)
        assertEquals(true, draft[OverlayServantAscensionPolicy.KEY_REDIRECT])
        assertEquals(true, draft[OverlayServantAscensionPolicy.KEY_PERFORM])
        assertEquals(true, draft["level_redirect_servant_grail"])

        OverlayServantAscensionPolicy.applyModeToDraft(state, "Cn", "ServantLevel", ServantAscensionMode.REDIRECT)
        assertEquals(true, draft[OverlayServantAscensionPolicy.KEY_REDIRECT])
        assertEquals(false, draft[OverlayServantAscensionPolicy.KEY_PERFORM])

        OverlayServantAscensionPolicy.applyModeToDraft(state, "Cn", "ServantLevel", ServantAscensionMode.NONE)
        assertEquals(false, draft[OverlayServantAscensionPolicy.KEY_REDIRECT])
        assertEquals(false, draft[OverlayServantAscensionPolicy.KEY_PERFORM])

        // Parser reads optional ascensionUi cleanly while preserving boolean field contract
        val fieldsJson = Json.parseToJsonElement(
            """
            [
              {
                "key": "level_redirect_servant_ascension",
                "label": "升级后前往灵基再临",
                "kind": "boolean",
                "value": false,
                "ascensionUi": {
                  "label": "满级灵基再临",
                  "noneLabel": "不处理",
                  "redirectLabel": "仅跳转",
                  "performLabel": "自动再临",
                  "duplicateHint": "不支持对重复从者的灵基再临。"
                }
              },
              {
                "key": "level_perform_servant_ascension",
                "label": "自动执行灵基再临",
                "kind": "boolean",
                "value": false
              },
              {
                "key": "level_redirect_servant_grail",
                "label": "升级后前往圣杯转临",
                "kind": "boolean",
                "value": false
              }
            ]
            """.trimIndent(),
        ).jsonArray
        val parsed = OverlayTemplateFieldParser.parseFields(fieldsJson)
        assertEquals(3, parsed.size)
        val redirectField = parsed[0] as ParsedOverlayField.BoolField
        assertEquals("满级灵基再临", redirectField.ascensionUi?.groupLabel)
        assertEquals("不处理", redirectField.ascensionUi?.noneLabel)
        assertEquals("仅跳转", redirectField.ascensionUi?.redirectLabel)
        assertEquals("自动再临", redirectField.ascensionUi?.performLabel)
        assertEquals("不支持对重复从者的灵基再临。", redirectField.ascensionUi?.duplicateHint)
        assertTrue(redirectField.toOptionSpec() is OverlayOptionFieldSpec.BoolField)
    }

    @Test
    fun battleFormHidesRefillCountWhenNoneAutoEnablesRunLimitOnPresetOrPlusAndAutoExpandsActiveMoreConditions() {
        // 1. O-P0-1: refill_count visibility hidden when refill_resource == "none", visible on any apple/SQ
        assertFalse(OverlayBattleRefillVisibilityPolicy.shouldShowRefillCount("none"))
        assertFalse(OverlayBattleRefillVisibilityPolicy.shouldShowRefillCount(""))
        assertFalse(OverlayBattleRefillVisibilityPolicy.shouldShowRefillCount("  "))
        for (res in listOf("Copper", "Bronze", "Silver", "Gold", "SQ")) {
            assertTrue("Expected refill_count visible for $res", OverlayBattleRefillVisibilityPolicy.shouldShowRefillCount(res))
        }

        // 2. O-P0-1: Run Limit quick presets (1/3/5/10) and '+' / direct input auto-enable should_limit_runs
        assertEquals(listOf(1L, 3L, 5L, 10L), OverlayRunLimitPolicy.QUICK_PRESETS)
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 5L),
            OverlayRunLimitPolicy.onPresetSelected(5L, min = 1L, max = 999L),
        )
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 10L),
            OverlayRunLimitPolicy.onPresetSelected(10L, min = 1L, max = 999L),
        )
        // Clicking '+' while disabled automatically enables limit_runs and bumps 1 -> 2
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 2L),
            OverlayRunLimitPolicy.onIncrementClicked(currentlyEnabled = false, currentValue = 1L, min = 1L, max = 999L),
        )
        // Clicking '+' while enabled bumps normally and clamps at max
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 999L),
            OverlayRunLimitPolicy.onIncrementClicked(currentlyEnabled = true, currentValue = 999L, min = 1L, max = 999L),
        )
        // Clicking '-' while disabled stays disabled; while enabled decrements down to min=1
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = false, limitRuns = 1L),
            OverlayRunLimitPolicy.onDecrementClicked(currentlyEnabled = false, currentValue = 1L, min = 1L, max = 999L),
        )
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 4L),
            OverlayRunLimitPolicy.onDecrementClicked(currentlyEnabled = true, currentValue = 5L, min = 1L, max = 999L),
        )
        // Direct typing auto-enables limit_runs
        assertEquals(
            RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = 12L),
            OverlayRunLimitPolicy.onDirectInput(12L, min = 1L, max = 999L),
        )

        // 3. O-P0-1: Collapsible "More conditions" defaults collapsed, auto-expands whenever ANY item is active,
        // and ignores should_limit_mats when omitted from the battle template's fields!
        val fullKeys = setOf("wait_for_ap_regeneration", "should_limit_mats", "should_limit_ces")
        val noMatsKeys = setOf("wait_for_ap_regeneration", "should_limit_ces")

        val allOff = mapOf<String, Any>(
            "wait_for_ap_regeneration" to false,
            "should_limit_mats" to false,
            "should_limit_ces" to false,
        )
        assertEquals(0, OverlayBattleMoreConditionsPolicy.activeConditionCount(allOff, fullKeys))
        assertFalse(OverlayBattleMoreConditionsPolicy.shouldAutoExpand(allOff, fullKeys))
        assertFalse(OverlayBattleMoreConditionsPolicy.resolveInitialExpanded(null, allOff, fullKeys))
        assertTrue(OverlayBattleMoreConditionsPolicy.resolveInitialExpanded(true, allOff, fullKeys))

        // Each of the 3 low-frequency toggles independently triggers auto-expand when enabled
        for (activeKey in OverlayBattleMoreConditionsPolicy.MORE_CONDITION_TOGGLE_KEYS) {
            val activeDraft = allOff + (activeKey to true)
            assertEquals(1, OverlayBattleMoreConditionsPolicy.activeConditionCount(activeDraft, fullKeys))
            assertTrue("Expected auto-expand for $activeKey", OverlayBattleMoreConditionsPolicy.shouldAutoExpand(activeDraft, fullKeys))
            assertTrue(OverlayBattleMoreConditionsPolicy.resolveInitialExpanded(false, activeDraft, fullKeys))
        }

        // When a battle config has no tracked materials (should_limit_mats absent from fields),
        // stale persisted should_limit_mats=true does NOT falsely expand More conditions
        val staleMatDraft = allOff + ("should_limit_mats" to true)
        assertEquals(0, OverlayBattleMoreConditionsPolicy.activeConditionCount(staleMatDraft, noMatsKeys))
        assertFalse(OverlayBattleMoreConditionsPolicy.shouldAutoExpand(staleMatDraft, noMatsKeys))
        assertFalse(OverlayBattleMoreConditionsPolicy.resolveInitialExpanded(null, staleMatDraft, noMatsKeys))
    }

    @Test
    fun emberFieldLabelPolicyIdentifiesLegacyVerboseLabelsForLocalizedFallback() {
        // H-P1-5: Legacy verbose labels and bare keys trigger Android strings.xml plain-language fallback
        for (legacy in listOf(
            "max_gold_ember_set_size",
            "每组金种火数量上限",
            "每組金種火數量上限",
            "Maximum gold ember stack",
            "金種火 1 枠あたりの最大数",
            "금종화 묶음당 최대 수량",
        )) {
            assertTrue(
                "Expected legacy fallback for set size '$legacy'",
                OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback("max_gold_ember_set_size", legacy),
            )
        }
        assertFalse(
            OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback("max_gold_ember_set_size", "单格最多领几张金种火"),
        )
        for (legacy in listOf(
            "max_gold_ember_total_count",
            "金种火总数上限",
            "金種火總數上限",
            "Maximum total gold embers",
            "金種火の合計上限数",
            "금종화 총 수량 상한",
        )) {
            assertTrue(
                "Expected legacy fallback for total count '$legacy'",
                OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback("max_gold_ember_total_count", legacy),
            )
        }
        assertFalse(
            OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback("max_gold_ember_total_count", "总共最多领几张金种火"),
        )
        assertFalse(
            OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback("limit_runs", "每组金种火数量上限"),
        )
    }

    @Test
    fun lotteryEmberVisibilityPolicyHidesBothEmberLimitsWhenDisabledAndAlwaysShowsForPresentBox() {
        // O-P2-1: Lottery hides both ember limit rows (`View.GONE`) when receive_embers_when_gift_box_full is false
        assertTrue(OverlayLotteryEmberVisibilityPolicy.isEmberLimitField("max_gold_ember_set_size"))
        assertTrue(OverlayLotteryEmberVisibilityPolicy.isEmberLimitField("max_gold_ember_total_count"))
        assertFalse(OverlayLotteryEmberVisibilityPolicy.isEmberLimitField("receive_embers_when_gift_box_full"))
        assertFalse(OverlayLotteryEmberVisibilityPolicy.isEmberLimitField("limit_runs"))

        assertFalse(
            OverlayLotteryEmberVisibilityPolicy.shouldShowEmberLimitField(
                mode = "Lottery",
                receiveEmbersWhenGiftBoxFull = false,
            ),
        )
        assertTrue(
            OverlayLotteryEmberVisibilityPolicy.shouldShowEmberLimitField(
                mode = "Lottery",
                receiveEmbersWhenGiftBoxFull = true,
            ),
        )
        // PresentBox mode always keeps both gold ember limit rows visible
        assertTrue(
            OverlayLotteryEmberVisibilityPolicy.shouldShowEmberLimitField(
                mode = "PresentBox",
                receiveEmbersWhenGiftBoxFull = false,
            ),
        )
    }

    @Test
    fun ceBombRarityPolicyParsesDualPillLabelsAndWritesStrictIntegerProtocolValues() {
        // O-P2-1: CEBomb `ce_bomb_target_rarity` (1..2) uses 1★/2★ dual pills while preserving integer 1/2 wire contract
        val enrichedFieldsJson = Json.parseToJsonElement(
            """
            [
              {
                "key": "ce_bomb_target_rarity",
                "label": "目标礼装星级",
                "kind": "number",
                "value": 1,
                "min": 1,
                "max": 2,
                "ceBombRarityUi": {
                  "star1Label": "1★ 礼装",
                  "star2Label": "2★ 礼装"
                }
              }
            ]
            """.trimIndent(),
        ).jsonArray
        val enrichedParsed = OverlayTemplateFieldParser.parseFields(enrichedFieldsJson)
        assertEquals(1, enrichedParsed.size)
        val enrichedField = enrichedParsed[0] as ParsedOverlayField.NumberField
        assertTrue(OverlayCeBombRarityPolicy.isCeBombRarityField("CEBomb", enrichedField))
        assertFalse(OverlayCeBombRarityPolicy.isCeBombRarityField("Battle", enrichedField))
        assertEquals("1★ 礼装", enrichedField.ceBombRarityUi?.star1Label)
        assertEquals("2★ 礼装", enrichedField.ceBombRarityUi?.star2Label)
        assertTrue(enrichedField.toOptionSpec() is OverlayOptionFieldSpec.NumberField)

        // Legacy template without `ceBombRarityUi` still qualifies for dual-pill UI with fallback XML labels
        val legacyFieldsJson = Json.parseToJsonElement(
            """[{"key":"ce_bomb_target_rarity","label":"CE bomb target rarity","kind":"number","value":2,"min":1,"max":2}]""",
        ).jsonArray
        val legacyField = OverlayTemplateFieldParser.parseFields(legacyFieldsJson)[0] as ParsedOverlayField.NumberField
        assertTrue(OverlayCeBombRarityPolicy.isCeBombRarityField("CEBomb", legacyField))
        assertNull(legacyField.ceBombRarityUi)
        assertEquals(2L, legacyField.defaultValue)

        // Wider numeric bounds do not trigger CEBomb dual-pill mode
        val wideField = ParsedOverlayField.NumberField("ce_bomb_target_rarity", "Rarity", 1L, 1L, 3L)
        assertFalse(OverlayCeBombRarityPolicy.isCeBombRarityField("CEBomb", wideField))

        // Normalization & draft/store round-trip keep strict integer 1L / 2L values
        assertEquals(1L, OverlayCeBombRarityPolicy.normalizeRarity(0L))
        assertEquals(1L, OverlayCeBombRarityPolicy.normalizeRarity(1L))
        assertEquals(2L, OverlayCeBombRarityPolicy.normalizeRarity(2L))
        assertEquals(1L, OverlayCeBombRarityPolicy.normalizeRarity(5L))

        val state = OverlayWorkbenchState()
        state.syncServer("Cn", "Cn")
        val draft = state.draftFor("Cn", "CEBomb", mapOf("ce_bomb_target_rarity" to 1L))
        OverlayCeBombRarityPolicy.applyRarityToDraft(state, "Cn", "CEBomb", 2L)
        assertEquals(2L, draft["ce_bomb_target_rarity"])
        OverlayCeBombRarityPolicy.applyRarityToDraft(state, "Cn", "CEBomb", 1L)
        assertEquals(1L, draft["ce_bomb_target_rarity"])

        val store = OverlayOptionsStore(DurableMemoryStorage())
        store.saveValues("Cn", "CEBomb", mapOf("ce_bomb_target_rarity" to 2L))
        val hydrated = store.hydrateForTemplate("Cn", "CEBomb", listOf(enrichedField.toOptionSpec()))
        assertEquals(2L, hydrated["ce_bomb_target_rarity"])
    }
}
