package io.github.heptagon196.fgaa

import io.github.heptagon196.fgaa.overlay.OverlayBattleBadgePolicy
import io.github.heptagon196.fgaa.overlay.OverlayCeBombRarityPolicy
import io.github.heptagon196.fgaa.overlay.OverlayTemplateFieldParser
import io.github.heptagon196.fgaa.overlay.ParsedOverlayField
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Cross-stack shared JSON contract fixture test (Astra Arch #32).
 *
 * Reads the exact `upstream/mxu/tests/fixtures/overlay-contract-fixture.json` verified simultaneously
 * by TypeScript (`overlayContractFixture.test.ts`) and Rust (`fgaa_overlay_options.rs`) tests.
 */
class OverlayContractFixtureTest {
    private class MemoryStorage : OverlayKeyValueStorage {
        private val map = linkedMapOf<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String) { map[key] = value }
    }

    private fun loadFixtureRoot(): JsonObject {
        val candidates = listOf(
            File("../../../../tests/fixtures/overlay-contract-fixture.json"),
            File("upstream/mxu/tests/fixtures/overlay-contract-fixture.json"),
            File("../tests/fixtures/overlay-contract-fixture.json"),
            File("tests/fixtures/overlay-contract-fixture.json"),
        )
        val fixtureFile = candidates.firstOrNull { it.isFile }
            ?: error(
                "Could not locate shared overlay-contract-fixture.json from cwd=${File(".").absolutePath}",
            )
        return Json.parseToJsonElement(fixtureFile.readText(Charsets.UTF_8)).jsonObject
    }

    @Test
    fun allFiveLocaleAppearancesStayUnder32KiBAndParseEveryRequiredKeyAndStopReason() {
        val root = loadFixtureRoot()
        val maxBytes = root["limits"]!!.jsonObject["maxAppearanceBytes"]!!.jsonPrimitive.content.toInt()
        assertEquals(OverlayAppearance.MAX_PAYLOAD_BYTES, maxBytes)

        val expectedServers = root["servers"]!!.jsonArray.map { it.jsonPrimitive.content }
        val expectedModes = root["modes"]!!.jsonArray.map { it.jsonPrimitive.content }
        val expectedStopReasons = root["stopReasonKeys"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(7, expectedServers.size)
        assertEquals(9, expectedModes.size)
        assertEquals(29, expectedStopReasons.size)

        val appearances = root["appearances"]!!.jsonObject
        val expectedLocales = listOf("zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR")
        assertEquals(expectedLocales.toSet(), appearances.keys)

        val removedDeprecatedKeys = listOf(
            "cancel",
            "retry",
            "detectPage",
            "cancelDetection",
            "manualChoose",
            "chooseConfig",
            "otherFunctions",
            "serverLabel",
            "autoDetectedServer",
            "detectionConfirm",
            "detectionFailed",
            "detectedFallback",
            "quickLaunch",
        )

        for (locale in expectedLocales) {
            val rawObj = appearances[locale]!!.jsonObject
            val rawStrings = rawObj["strings"]!!.jsonObject
            for (deprecated in removedDeprecatedKeys) {
                assertFalse(
                    "Locale $locale fixture must not contain removed deprecated key $deprecated",
                    rawStrings.containsKey(deprecated),
                )
            }
            val rawJson = rawObj.toString()
            val byteLen = rawJson.toByteArray(Charsets.UTF_8).size
            assertTrue("Locale $locale payload ($byteLen B) exceeds $maxBytes B", byteLen <= maxBytes)

            val parsed = OverlayAppearance.parseFromJson(rawJson, systemDark = false)
            assertEquals(locale, parsed.language)
            val s = parsed.strings

            // Verify all active P2 #25 & Wave 3/4 keys parsed cleanly and format placeholders without throwing
            assertTrue(s.decreaseField.isNotBlank())
            assertTrue(s.increaseField.isNotBlank())
            assertTrue(s.clearSearch.isNotBlank())
            assertTrue(s.dragControls.isNotBlank())
            assertTrue(s.unsupportedMode.isNotBlank())
            assertTrue(s.serverMismatchTitle.isNotBlank())
            assertTrue(s.serverMismatchWarning.isNotBlank())
            assertTrue(s.serverMismatchConfirm.isNotBlank())
            assertTrue(s.sqConfirmTitle.isNotBlank())
            assertTrue(s.sqConfirmWarning.isNotBlank())
            assertTrue(s.sqConfirmAction.isNotBlank())
            assertTrue(s.noSavedPresets.isNotBlank())
            assertTrue(s.preparing.isNotBlank())
            assertTrue(s.serverChangedError.isNotBlank())
            assertTrue(s.foregroundLostError.isNotBlank())
            assertTrue(s.capsuleResume.isNotBlank())
            assertTrue(s.capsuleStopAfterRun.isNotBlank())
            assertTrue(s.capsuleStop.isNotBlank())
            assertTrue(s.capsuleOpenApp.isNotBlank())
            assertTrue(s.startWithRuns.isNotBlank())
            assertTrue(s.stopAfterRunPending.isNotBlank())
            assertTrue(s.noBattleConfigsHint.isNotBlank())
            assertTrue(s.moreConditions.isNotBlank())
            assertTrue(s.otherToolsEntry.isNotBlank())
            assertTrue(s.formatRemoteConnected("tuner").contains(" · "))
            for (resKey in listOf("none", "Copper", "Bronze", "Silver", "Gold", "SQ")) {
                assertTrue("Locale $locale missing refillShortLabels[$resKey]", s.refillShortLabels[resKey]?.isNotBlank() == true)
            }
            for (phaseKey in listOf("battle", "support", "navigation", "ap_regen", "attention", "next_run_ready")) {
                assertTrue("Locale $locale missing activePhases[$phaseKey]", s.activePhases[phaseKey]?.isNotBlank() == true)
            }
            if (locale == "zh-CN") {
                assertEquals("不吃", s.refillShortLabel("none"))
                assertEquals("赤铜", s.refillShortLabel("Copper"))
                assertEquals("青铜", s.refillShortLabel("Bronze"))
                assertEquals("银果", s.refillShortLabel("Silver"))
                assertEquals("金果", s.refillShortLabel("Gold"))
                assertEquals("圣晶石", s.refillShortLabel("SQ"))
                assertEquals("更多条件", s.moreConditions)
                assertEquals("其他工具（抽池/领礼物等）", s.otherToolsEntry)
                assertEquals("确认跨区服启动", s.serverMismatchConfirm)
                assertEquals("确认消耗圣晶石", s.sqConfirmAction)
                assertEquals("暂无预设任务", s.noSavedPresets)
                assertEquals("准备中…", s.preparing)
                assertEquals("前台区服已切换，请重开悬浮窗", s.serverChangedError)
                assertEquals("暂不支持该页", s.unsupportedMode)
                assertEquals("继续", s.capsuleResume)
                assertEquals("局后停", s.capsuleStopAfterRun)
                assertEquals("停止", s.capsuleStop)
                assertEquals("主界面", s.capsuleOpenApp)
                assertEquals("战斗中", s.phaseDisplayName("battle"))
                assertEquals("选助战", s.phaseDisplayName("support"))
                assertEquals("定位关卡", s.phaseDisplayName("navigation"))
                assertEquals("等待回体", s.phaseDisplayName("ap_regen"))
                assertEquals("待处理", s.phaseDisplayName("attention"))
                assertEquals("PC 远程连接中 · 可调参", s.formatRemoteConnected("tuner"))
                assertEquals("礼装搓丸子", s.modeDisplayName("CEBomb"))
                assertEquals("无限池", s.modeDisplayName("Lottery"))
                assertEquals("吃果", s.refillsLabel)
                assertEquals("掉礼装", s.ceDropsLabel)
                assertEquals("拖动运行控制", s.dragControls)
            }
            if (locale == "zh-TW") {
                assertEquals("PC 遠端連線中 · 可調參", s.formatRemoteConnected("tuner"))
                assertEquals("禮裝搓丸子", s.modeDisplayName("CEBomb"))
                assertEquals("無限池", s.modeDisplayName("Lottery"))
                assertEquals("吃果", s.refillsLabel)
                assertEquals("掉禮裝", s.ceDropsLabel)
                assertEquals("拖曳執行控制", s.dragControls)
            }

            assertTrue(s.formatDecreaseField("Runs").contains("Runs"))
            assertTrue(s.formatIncreaseField("Runs").contains("Runs"))
            assertTrue(s.formatStartWithRuns(10).contains("10"))
            val mismatchFormatted = s.formatServerMismatchWarning("Cn", "Jp")
            assertTrue(mismatchFormatted.contains("Cn") && mismatchFormatted.contains("Jp"))

            // All 7 servers, 9 modes, and 29 stopReasons must be present and non-blank
            for (srv in expectedServers) {
                assertTrue("Locale $locale missing server $srv", s.servers[srv]?.isNotBlank() == true)
            }
            for (mode in expectedModes) {
                assertTrue("Locale $locale missing mode $mode", s.modes[mode]?.isNotBlank() == true)
            }
            for (code in expectedStopReasons) {
                assertTrue("Locale $locale missing stopReason $code", s.stopReasons[code]?.isNotBlank() == true)
                assertEquals(s.stopReasons[code], s.localizeStopReason(code))
            }
        }
    }

    @Test
    fun legacyAppearancePayloadParsesCleanlyWithFallbacks() {
        val root = loadFixtureRoot()
        val legacyJson = root["legacyAppearance"]!!.toString()
        val parsed = OverlayAppearance.parseFromJson(legacyJson, systemDark = false)
        assertTrue(parsed.dark)
        assertEquals("en-US", parsed.language)
        assertEquals("Start", parsed.strings.start)
        assertEquals("Pause", parsed.strings.pause)
        assertEquals("Clear search", parsed.strings.clearSearch)
        assertEquals("More conditions", parsed.strings.moreConditions)
        assertEquals("Other tools (FP / Gifts…)", parsed.strings.otherToolsEntry)
        assertEquals("Gold", parsed.strings.refillShortLabel("Gold"))
        assertEquals(OverlayStrings.DEFAULT_STOP_REASONS.size, parsed.strings.stopReasons.size)
    }

    @Test
    fun fullCatalogTemplatesHydrateOppositeServerSqOverridesAndCoverAllModes() {
        val root = loadFixtureRoot()
        val expectedServers = root["servers"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet()
        val expectedLaunchableModes = root["launchableModes"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet()

        val fullCatalog = root["catalogs"]!!.jsonObject["full"]!!.jsonObject
        val launchers = fullCatalog["launchers"]!!.jsonArray

        val seenServers = mutableSetOf<String>()
        val seenModes = mutableSetOf<String>()
        var jpBfgoTemplate: JsonObject? = null
        var enBfgoTemplate: JsonObject? = null
        var ceBombTemplate: JsonObject? = null

        for (elem in launchers) {
            val tpl = elem.jsonObject
            val srv = tpl["server"]!!.jsonPrimitive.content
            val mode = tpl["mode"]!!.jsonPrimitive.content
            seenServers.add(srv)
            seenModes.add(mode)
            if (mode == "Battle") {
                val sub = (tpl["subtitle"] as? JsonPrimitive)?.contentOrNull
                assertFalse(
                    "Battle template ${tpl["id"]} must not carry redundant Battle subtitle",
                    sub != null && OverlayBattleBadgePolicy.isRedundantBattleLabel(sub, "Battle"),
                )
                val badges = (tpl["badges"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
                assertFalse(
                    "Battle template ${tpl["id"]} must not carry redundant Battle badge",
                    badges.any { OverlayBattleBadgePolicy.isRedundantBattleLabel(it, "Battle") },
                )
            }
            val parsedFields = OverlayTemplateFieldParser.parseFields(tpl["fields"] as? JsonArray)
            for (f in parsedFields) {
                assertTrue("Field ${f.key} in ${tpl["id"]} must have non-blank label", f.label.isNotBlank())
                if (f is ParsedOverlayField.ChoiceField) {
                    assertTrue(f.choices.isNotEmpty())
                    f.choices.forEach { (_, cLabel) -> assertTrue(cLabel.isNotBlank()) }
                }
            }
            if (srv == "Jp BFGO" && mode == "Battle") jpBfgoTemplate = tpl
            if (srv == "En BFGO" && mode == "Battle") enBfgoTemplate = tpl
            if (mode == "CEBomb") ceBombTemplate = tpl
        }

        assertNotNull("Expected CEBomb template in fixture", ceBombTemplate)
        val ceBombFields = OverlayTemplateFieldParser.parseFields(ceBombTemplate!!["fields"] as? JsonArray)
        val ceRarityField = ceBombFields.filterIsInstance<ParsedOverlayField.NumberField>().first {
            it.key == OverlayCeBombRarityPolicy.KEY_TARGET_RARITY
        }
        assertTrue(OverlayCeBombRarityPolicy.isCeBombRarityField("CEBomb", ceRarityField))
        assertEquals(1L, ceRarityField.min)
        assertEquals(2L, ceRarityField.max)
        assertEquals("1★ CE", ceRarityField.ceBombRarityUi?.star1Label)
        assertEquals("2★ CE", ceRarityField.ceBombRarityUi?.star2Label)

        assertEquals(expectedServers, seenServers)
        assertEquals(expectedLaunchableModes, seenModes)
        assertNotNull("Expected Jp BFGO Battle template in fixture", jpBfgoTemplate)
        assertNotNull("Expected En BFGO Battle template in fixture", enBfgoTemplate)

        // Verify opposite SQ overrides: Jp BFGO hides SQ -> saved "SQ" MUST fall back to "none";
        // En BFGO allows SQ -> saved "SQ" MUST be preserved! (Astra P1 #10)
        val jpSpecs = OverlayTemplateFieldParser.parseFields(jpBfgoTemplate!!["fields"] as? JsonArray).map { it.toOptionSpec() }
        val enSpecs = OverlayTemplateFieldParser.parseFields(enBfgoTemplate!!["fields"] as? JsonArray).map { it.toOptionSpec() }

        val jpChoice = jpSpecs.filterIsInstance<OverlayOptionFieldSpec.ChoiceField>().first { it.key == "refill_resource" }
        val enChoice = enSpecs.filterIsInstance<OverlayOptionFieldSpec.ChoiceField>().first { it.key == "refill_resource" }
        assertFalse("Jp BFGO must forbid SQ", "SQ" in jpChoice.allowedChoices)
        assertTrue("En BFGO must allow SQ", "SQ" in enChoice.allowedChoices)

        val store = OverlayOptionsStore(MemoryStorage())
        store.saveValues("Jp BFGO", "Battle", mapOf("refill_resource" to "SQ", "refill_count" to 5L))
        store.saveValues("En BFGO", "Battle", mapOf("refill_resource" to "SQ", "refill_count" to 5L))

        val jpHydrated = store.hydrateForTemplate("Jp BFGO", "Battle", jpSpecs)
        val enHydrated = store.hydrateForTemplate("En BFGO", "Battle", enSpecs)
        assertEquals("none", jpHydrated["refill_resource"])
        assertEquals("SQ", enHydrated["refill_resource"])
    }

    @Test
    fun invalidTemplatesWithMissingOrBlankLabelsNeverCrashAndroidFieldParser() {
        // Astra Arch #32: Android must guard missing/blank field & choice labels gracefully at render time!
        val root = loadFixtureRoot()
        val invalidTemplates = root["invalidTemplates"]!!.jsonArray
        assertTrue(invalidTemplates.isNotEmpty())

        for (entry in invalidTemplates) {
            val obj = entry.jsonObject
            val name = obj["name"]!!.jsonPrimitive.content
            val tpl = obj["template"]!!.jsonObject
            val fields = tpl["fields"] as? JsonArray
            val parsed = OverlayTemplateFieldParser.parseFields(fields)
            assertTrue("Template $name should parse gracefully without crashing", parsed.isNotEmpty())
            for (field in parsed) {
                assertTrue("Fallback label must never be blank for $name/${field.key}", field.label.isNotBlank())
                if (field is ParsedOverlayField.ChoiceField) {
                    field.choices.forEach { (_, label) ->
                        assertTrue("Fallback choice label must never be blank in $name", label.isNotBlank())
                    }
                }
                if (field is ParsedOverlayField.NumberField) {
                    assertTrue("Bounds must be normalized min <= max in $name", field.min <= field.max)
                    assertTrue("Default must be clamped in [min..max] in $name", field.defaultValue in field.min..field.max)
                }
            }
        }
    }

    @Test
    fun coldStartAndroidStringsXmlMatchesSyncedAppearanceFixtureAcrossAllFiveLocales() {
        // O-P2-3: Guarantees zero terminology drift between cold-start strings.xml and WebView-synced overlayAppearance.ts.
        val root = loadFixtureRoot()
        val appearances = root["appearances"]!!.jsonObject
        val stopReasonKeys = root["stopReasonKeys"]!!.jsonArray.map { it.jsonPrimitive.content }

        val resDirCandidates = listOf(
            File("src/main/res"),
            File("app/src/main/res"),
            File("upstream/mxu/src-tauri/gen/android/app/src/main/res"),
        )
        val resDir = resDirCandidates.firstOrNull { it.isDirectory }
            ?: error("Could not locate Android res directory from cwd=${File(".").absolutePath}")

        val localeToValuesDir = mapOf(
            "en-US" to "values",
            "zh-CN" to "values-zh",
            "zh-TW" to "values-zh-rTW",
            "ja-JP" to "values-ja",
            "ko-KR" to "values-ko",
        )
        val scalarKeyToXml = mapOf(
            "modeTitle" to "overlay_mode",
            "presetsTab" to "overlay_presets_tab",
            "currentPageTab" to "overlay_current_page_tab",
            "start" to "overlay_start",
            "close" to "overlay_close",
            "openApp" to "overlay_open_app",
            "detecting" to "overlay_detecting",
            "resetLimits" to "overlay_reset_limits",
            "noPresets" to "overlay_no_presets",
            "noMatchingConfig" to "overlay_no_matching_config",
            "startFailedTitle" to "overlay_start_failed",
            "configChanged" to "overlay_configuration_changed",
            "launchFailedDetail" to "overlay_launch_failed_detail",
            "invalidNumber" to "overlay_invalid_number",
            "decreaseField" to "overlay_decrease",
            "increaseField" to "overlay_increase",
            "clearSearch" to "overlay_clear_search",
            "unsupportedMode" to "overlay_unsupported_mode",
            "serverMismatchTitle" to "overlay_server_mismatch_title",
            "serverMismatchWarning" to "overlay_server_mismatch_warning",
            "serverMismatchConfirm" to "overlay_server_mismatch_confirm",
            "sqConfirmTitle" to "overlay_sq_confirm_title",
            "sqConfirmWarning" to "overlay_sq_confirm_warning",
            "sqConfirmAction" to "overlay_sq_confirm_action",
            "noSavedPresets" to "overlay_no_saved_presets",
            "preparing" to "overlay_preparing",
            "serverChangedError" to "overlay_server_changed",
            "foregroundLostError" to "overlay_foreground_lost",
            "capsuleResume" to "overlay_capsule_resume",
            "capsuleStopAfterRun" to "overlay_capsule_stop_after_run",
            "capsuleStop" to "overlay_capsule_stop",
            "capsuleOpenApp" to "overlay_capsule_open_app",
            "startWithRuns" to "overlay_start_with_runs",
            "stopAfterRunPending" to "overlay_stop_after_run_pending",
            "noBattleConfigsHint" to "overlay_no_battle_configs_hint",
            "pause" to "task_pause",
            "resume" to "task_resume",
            "pausePending" to "task_pause_pending",
            "stop" to "overlay_stop",
            "stopAfterRun" to "overlay_stop_after_run",
            "cancelStopAfterRun" to "overlay_cancel_stop_after_run",
            "stopAfterRunArmed" to "overlay_stop_after_run_armed",
            "runsLabel" to "overlay_runs_label",
            "refillsLabel" to "overlay_refills_label",
            "ceDropsLabel" to "overlay_ce_drops_label",
            "remoteConnected" to "overlay_remote_connected",
            "remoteRoleObserver" to "overlay_remote_role_observer",
            "remoteRoleTuner" to "overlay_remote_role_tuner",
            "remoteRoleOperator" to "overlay_remote_role_operator",
            "remoteDisconnectDesc" to "overlay_remote_disconnect_desc",
            "dragControls" to "controls_drag",
            "searchPlaceholder" to "overlay_search_placeholder",
            "noSearchResults" to "overlay_no_search_results",
            "battleConfigs" to "overlay_battle_configs",
            "utilityModes" to "overlay_utility_modes",
            "recentTag" to "overlay_recent_tag",
            "lastStopNotice" to "overlay_last_stop_notice",
            "backToLauncher" to "overlay_back_to_launcher",
            "detectedPrefix" to "overlay_detected_prefix",
            "rescanPage" to "overlay_rescan_page",
            "noExtraOptionsHint" to "overlay_no_extra_options_hint",
            "moreConditions" to "overlay_more_conditions",
            "otherToolsEntry" to "overlay_other_tools_entry",
        )
        val modeKeyToXml = mapOf(
            "Battle" to "overlay_mode_battle",
            "FP" to "overlay_mode_fp",
            "Lottery" to "overlay_mode_lottery",
            "PresentBox" to "overlay_mode_present_box",
            "CEBomb" to "overlay_mode_ce_bomb",
            "ServantLevel" to "overlay_mode_servant_level",
            "SupportImageMaker" to "overlay_mode_support_image_maker",
            "Navigate" to "overlay_mode_navigate",
            "StartGame" to "overlay_mode_start_game",
        )
        val refillKeyToXml = mapOf(
            "none" to "overlay_refill_short_none",
            "Copper" to "overlay_refill_short_copper",
            "Bronze" to "overlay_refill_short_bronze",
            "Silver" to "overlay_refill_short_silver",
            "Gold" to "overlay_refill_short_gold",
            "SQ" to "overlay_refill_short_sq",
        )
        val phaseKeyToXml = mapOf(
            "battle" to "overlay_phase_battle",
            "support" to "overlay_phase_support",
            "navigation" to "overlay_phase_navigation",
            "ap_regen" to "overlay_phase_ap_regen",
            "attention" to "overlay_phase_attention",
            "next_run_ready" to "overlay_phase_next_run_ready",
        )
        val removedXmlNames = setOf(
            "overlay_cancel",
            "overlay_retry",
            "overlay_detect",
            "overlay_cancel_detection",
            "overlay_manual_choose",
            "overlay_confirm_function",
            "overlay_other_functions",
            "overlay_server",
            "overlay_auto_detected_server",
            "overlay_detection_confirm",
            "overlay_detection_failed",
            "overlay_detected_fallback",
            "overlay_quick_launch",
        )

        val dbf = DocumentBuilderFactory.newInstance()
        for ((locale, valuesDirName) in localeToValuesDir) {
            val xmlFile = File(resDir, "$valuesDirName/strings.xml")
            assertTrue("Missing $xmlFile", xmlFile.isFile)
            val doc = dbf.newDocumentBuilder().parse(xmlFile)
            val xmlStrings = linkedMapOf<String, String>()
            val stringNodes = doc.getElementsByTagName("string")
            for (i in 0 until stringNodes.length) {
                val node = stringNodes.item(i)
                val name = node.attributes.getNamedItem("name").nodeValue
                val text = node.textContent.replace("\\'", "'").replace("\\\"", "\"")
                xmlStrings[name] = text
            }
            for (removed in removedXmlNames) {
                assertFalse("Deprecated XML string $removed still exists in $valuesDirName", removed in xmlStrings)
            }
            assertTrue("Missing overlay_ce_bomb_rarity_1 in $valuesDirName", xmlStrings["overlay_ce_bomb_rarity_1"]?.isNotBlank() == true)
            assertTrue("Missing overlay_ce_bomb_rarity_2 in $valuesDirName", xmlStrings["overlay_ce_bomb_rarity_2"]?.isNotBlank() == true)

            val syncedStrings = appearances[locale]!!.jsonObject["strings"]!!.jsonObject
            for ((jsonKey, xmlKey) in scalarKeyToXml) {
                assertEquals(
                    "Cold-start vs synced mismatch for $locale.$jsonKey ($xmlKey)",
                    syncedStrings[jsonKey]!!.jsonPrimitive.content,
                    xmlStrings[xmlKey],
                )
            }
            val syncedModes = syncedStrings["modes"]!!.jsonObject
            for ((modeKey, xmlKey) in modeKeyToXml) {
                assertEquals(
                    "Cold-start vs synced mode mismatch for $locale.modes.$modeKey",
                    syncedModes[modeKey]!!.jsonPrimitive.content,
                    xmlStrings[xmlKey],
                )
            }
            val syncedRefill = syncedStrings["refillShortLabels"]!!.jsonObject
            for ((resKey, xmlKey) in refillKeyToXml) {
                assertEquals(
                    "Cold-start vs synced refillShort mismatch for $locale.$resKey",
                    syncedRefill[resKey]!!.jsonPrimitive.content,
                    xmlStrings[xmlKey],
                )
            }
            val syncedPhases = syncedStrings["activePhases"]!!.jsonObject
            for ((phaseKey, xmlKey) in phaseKeyToXml) {
                assertEquals(
                    "Cold-start vs synced activePhase mismatch for $locale.$phaseKey",
                    syncedPhases[phaseKey]!!.jsonPrimitive.content,
                    xmlStrings[xmlKey],
                )
            }
            val syncedStopReasons = syncedStrings["stopReasons"]!!.jsonObject
            for (code in stopReasonKeys) {
                assertEquals(
                    "Cold-start vs synced stopReason mismatch for $locale.$code",
                    syncedStopReasons[code]!!.jsonPrimitive.content,
                    xmlStrings["overlay_stop_reason_$code"],
                )
            }
            val arrayNodes = doc.getElementsByTagName("string-array")
            val xmlServers = mutableListOf<String>()
            for (i in 0 until arrayNodes.length) {
                val arrNode = arrayNodes.item(i)
                if (arrNode.attributes.getNamedItem("name").nodeValue == "overlay_servers") {
                    val children = arrNode.childNodes
                    for (j in 0 until children.length) {
                        val child = children.item(j)
                        if (child.nodeName == "item") xmlServers.add(child.textContent)
                    }
                }
            }
            val syncedServers = syncedStrings["servers"]!!.jsonObject
            assertEquals(CurrentPageLauncher.SUPPORTED_SERVERS.size, xmlServers.size)
            for (idx in CurrentPageLauncher.SUPPORTED_SERVERS.indices) {
                val srvKey = CurrentPageLauncher.SUPPORTED_SERVERS[idx]
                assertEquals(
                    "Cold-start vs synced server mismatch for $locale.servers.$srvKey",
                    syncedServers[srvKey]!!.jsonPrimitive.content,
                    xmlServers[idx],
                )
            }
        }
    }
}
