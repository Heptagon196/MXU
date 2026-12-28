package io.github.heptagon196.fgaa

import io.github.fgaa.host.NavigationRpcHandler
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class NavigationBridgeContractTest {
    @Test
    fun validateNavigateRunAcceptsWhitelistedNavigationLauncherFieldsAndRejectsUnknowns() {
        val validSnapshot = buildJsonObject {
            put("protocol", 1)
            put("taskId", "nav-check-1")
            put("mode", "Navigate")
            put("server", "Cn")
            putJsonObject("launcher") {
                put("navigation_root", "/data/user/0/io.github.heptagon196.fgaa/files/data/fgaa/navigation")
                put("navigation_ota_dir", "/data/user/0/io.github.heptagon196.fgaa/files/data/fgaa/navigation/ota")
                put("navigation_catalog_rev", 3)
                put("navigation_preferred_pack_id", "cn-fuyuki-xb")
            }
            putJsonObject("battleConfig") {
                put("autoskill_name", "X-B Test")
                put("autoskill_cmd", "a1")
                putJsonObject("fgaa_chaldea") {
                    put("version", 1)
                    put("region", "cn")
                    putJsonObject("quest") {
                        put("id", 93000002)
                        put("phase", 3)
                    }
                }
            }
            putJsonObject("globals") {}
        }

        val res = NavigationRpcHandler.validateNavigateRun(validSnapshot)
        assertTrue(res["valid"]!!.jsonPrimitive.boolean)
        assertEquals("Navigate", res["mode"]!!.jsonPrimitive.content)
        assertEquals("cn", res["region"]!!.jsonPrimitive.content)
        assertEquals(93000002, res["questId"]!!.jsonPrimitive.int)
        assertEquals(3, res["phase"]!!.jsonPrimitive.int)

        val badSnapshot = buildJsonObject {
            put("protocol", 1)
            put("taskId", "nav-check-2")
            put("mode", "Navigate")
            put("server", "Cn")
            putJsonObject("launcher") {
                put("unknown_rogue_field", "boom")
            }
            putJsonObject("battleConfig") {
                put("autoskill_name", "X-B Test")
                put("autoskill_cmd", "a1")
                putJsonObject("fgaa_chaldea") {
                    put("version", 1)
                    put("region", "cn")
                    putJsonObject("quest") {
                        put("id", 93000002)
                        put("phase", 3)
                    }
                }
            }
            putJsonObject("globals") {}
        }
        assertThrows(IllegalArgumentException::class.java) {
            NavigationRpcHandler.validateNavigateRun(badSnapshot)
        }
    }

    @Test
    fun directJsonHandlesBuildNavCatalogAndSeedViaAndroidCoreJar() {
        val tempRoot = Files.createTempDirectory("android-nav-rpc-test")
        try {
            val buildReq = buildJsonObject {
                put("protocol", 1)
                put("id", "android-cat-1")
                put("operation", "buildNavCatalog")
                put("navigationRoot", tempRoot.toString())
                putJsonArray("installedPacks") {}
                putJsonObject("userPinnedSources") {}
                put("catalogRev", 1)
                put("canRollback", false)
                putJsonArray("activeLeases") {}
            }
            val rawBuild = NavigationRpcHandler.handleDirectJson("buildNavCatalog", buildReq.toString())
            val parsedBuild = Json.parseToJsonElement(rawBuild).jsonObject
            assertTrue("Expected ok=true from buildNavCatalog, got: $rawBuild", parsedBuild["ok"]!!.jsonPrimitive.boolean)
            assertEquals("android-cat-1", parsedBuild["id"]!!.jsonPrimitive.content)
            val catalog = parsedBuild["result"]!!.jsonObject["catalog"]!!.jsonObject
            assertEquals(1, catalog["catalogRev"]!!.jsonPrimitive.int)

            val seedReq = buildJsonObject {
                put("protocol", 1)
                put("id", "android-seed-1")
                put("operation", "navAuthoringSeed")
                put("region", "cn")
                put("warId", 100)
            }
            val rawSeed = NavigationRpcHandler.handleDirectJson("navAuthoringSeed", seedReq.toString())
            val parsedSeed = Json.parseToJsonElement(rawSeed).jsonObject
            assertTrue("Expected ok=true from navAuthoringSeed, got: $rawSeed", parsedSeed["ok"]!!.jsonPrimitive.boolean)
            assertFalse(parsedSeed["result"]!!.jsonObject["dataSource"]!!.jsonPrimitive.content.isBlank())
        } finally {
            tempRoot.toFile().deleteRecursively()
        }
    }
}
