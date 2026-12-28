package io.github.heptagon196.fgaa

import io.github.heptagon196.fgaa.overlay.OverlayTemplateFieldParser
import io.github.heptagon196.fgaa.overlay.ParsedOverlayField
import java.io.File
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

        for (locale in expectedLocales) {
            val rawJson = appearances[locale]!!.toString()
            val byteLen = rawJson.toByteArray(Charsets.UTF_8).size
            assertTrue("Locale $locale payload ($byteLen B) exceeds $maxBytes B", byteLen <= maxBytes)

            val parsed = OverlayAppearance.parseFromJson(rawJson, systemDark = false)
            assertEquals(locale, parsed.language)
            val s = parsed.strings

            // Verify all 12 new P2 #25 keys parsed cleanly and format placeholders without throwing
            assertTrue(s.decreaseField.isNotBlank())
            assertTrue(s.increaseField.isNotBlank())
            assertTrue(s.clearSearch.isNotBlank())
            assertTrue(s.detectedFallback.isNotBlank())
            assertTrue(s.unsupportedMode.isNotBlank())
            assertTrue(s.serverMismatchTitle.isNotBlank())
            assertTrue(s.serverMismatchWarning.isNotBlank())
            assertTrue(s.sqConfirmTitle.isNotBlank())
            assertTrue(s.sqConfirmWarning.isNotBlank())
            assertTrue(s.startWithRuns.isNotBlank())
            assertTrue(s.stopAfterRunPending.isNotBlank())
            assertTrue(s.noBattleConfigsHint.isNotBlank())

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

        for (elem in launchers) {
            val tpl = elem.jsonObject
            val srv = tpl["server"]!!.jsonPrimitive.content
            val mode = tpl["mode"]!!.jsonPrimitive.content
            seenServers.add(srv)
            seenModes.add(mode)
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
        }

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
}
