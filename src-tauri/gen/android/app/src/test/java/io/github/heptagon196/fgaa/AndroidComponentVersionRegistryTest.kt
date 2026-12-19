package io.github.heptagon196.fgaa

import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class AndroidComponentVersionRegistryTest {
    private val validSha = "a".repeat(64)
    private val localVersions = AndroidComponentVersions(
        apkVersion = "1.2.0",
        apkVersionCode = 120,
        abi = "arm64-v8a",
        signingFingerprint = "AA:BB:CC:DD:EE:FF:00:11",
        maaRuntimeVersion = "5.4.0",
        automationResourceVersion = "2026.12.1",
        chaldeaDataVersion = "2026.12.19",
    )

    @Test
    fun tracksAllComponentVersionsIndependentlyInJson() {
        val json = localVersions.toJson()
        assertEquals("1.2.0", json["apkVersion"]?.jsonPrimitive?.content)
        assertEquals("arm64-v8a", json["abi"]?.jsonPrimitive?.content)
        assertEquals("AA:BB:CC:DD:EE:FF:00:11", json["signingFingerprint"]?.jsonPrimitive?.content)
        assertEquals("5.4.0", json["maaRuntimeVersion"]?.jsonPrimitive?.content)
        assertEquals("2026.12.1", json["automationResourceVersion"]?.jsonPrimitive?.content)
        assertEquals("2026.12.19", json["chaldeaDataVersion"]?.jsonPrimitive?.content)
    }

    @Test
    fun selectsCandidateStrictlyByAbiSignatureAndCompatibleAppVersionRange() {
        val candidates = listOf(
            // Wrong ABI
            UpdateCandidate("automation_resources", "2026.12.9", "x86_64", "aabbccddeeff0011", "1.0.0", "1.9.9", "https://example.invalid/x86.zip", validSha),
            // Wrong signing fingerprint
            UpdateCandidate("automation_resources", "2026.12.8", "arm64-v8a", "9999999999999999", "1.0.0", "1.9.9", "https://example.invalid/sig.zip", validSha),
            // Requires newer app version
            UpdateCandidate("automation_resources", "2026.12.7", "arm64-v8a", "aabbccddeeff0011", "1.3.0", null, "https://example.invalid/min.zip", validSha),
            // Exceeds max app version
            UpdateCandidate("automation_resources", "2026.12.6", "arm64-v8a", "aabbccddeeff0011", "1.0.0", "1.1.9", "https://example.invalid/max.zip", validSha),
            // Valid lower candidate
            UpdateCandidate("automation_resources", "2026.12.2", "any", "aabbccddeeff0011", "1.0.0", "1.5.0", "https://example.invalid/ok2.zip", validSha),
            // Valid highest compatible candidate
            UpdateCandidate("automation_resources", "2026.12.5", "arm64-v8a", "AA:BB:CC:DD:EE:FF:00:11", "1.2.0", "1.5.0", "https://example.invalid/ok5.zip", validSha),
        )

        val result = AndroidComponentVersionRegistry.selectCandidate(localVersions, candidates)
        assertEquals(AndroidComponentVersionRegistry.STATUS_UPDATE_AVAILABLE, result.status)
        assertEquals("2026.12.5", result.selected?.version)
        assertEquals(4, result.rejected.size)
        assertTrue(result.rejected.any { it.reason.startsWith("abi_mismatch") })
        assertTrue(result.rejected.any { it.reason == "signature_mismatch" })
        assertTrue(result.rejected.any { it.reason.startsWith("app_version_below_min") })
        assertTrue(result.rejected.any { it.reason.startsWith("app_version_above_max") })

        // Already on 2026.12.5 -> UP_TO_DATE
        val upToDate = AndroidComponentVersionRegistry.selectCandidate(
            localVersions.copy(automationResourceVersion = "2026.12.5"),
            candidates,
        )
        assertEquals(AndroidComponentVersionRegistry.STATUS_UP_TO_DATE, upToDate.status)
        assertNull(upToDate.selected)

        // APK candidate without matching signature must be rejected
        val unsignedApk = UpdateCandidate("apk", "1.3.0", "arm64-v8a", null, "1.0.0", null, "https://example.invalid/app.apk", validSha)
        val apkRes = AndroidComponentVersionRegistry.selectCandidate(localVersions, listOf(unsignedApk), AndroidComponentVersions.COMPONENT_APK)
        assertEquals(AndroidComponentVersionRegistry.STATUS_NO_COMPATIBLE_CANDIDATE, apkRes.status)
        assertEquals("signature_mismatch", apkRes.rejected.single().reason)
    }

    @Test
    fun unconfiguredUpdateSourceIsSilentOnStartupAndExplanatoryOnManualCheck() {
        var fetchCalls = 0
        val unconfigured = UpdateSourceConfig(manifestUrl = "   ")

        val startup = AndroidComponentVersionRegistry.checkOnStartup(unconfigured, localVersions) {
            fetchCalls++
            emptyList()
        }
        assertEquals("unconfigured_silent", startup.status)
        assertFalse(startup.shouldNotifyUser)
        assertEquals(listOf("update_source_url"), startup.missingConfig)
        assertEquals("", startup.message)
        assertEquals(0, fetchCalls)

        val manual = AndroidComponentVersionRegistry.checkManually(unconfigured, localVersions) {
            fetchCalls++
            emptyList()
        }
        assertEquals("unconfigured", manual.status)
        assertTrue(manual.shouldNotifyUser)
        assertEquals(listOf("update_source_url"), manual.missingConfig)
        assertTrue(manual.message.contains("not configured", ignoreCase = true))
        assertEquals(0, fetchCalls)

        val manualJson = manual.toJson()
        assertEquals("unconfigured", manualJson["status"]?.jsonPrimitive?.content)
        assertTrue(manualJson["shouldNotifyUser"]!!.jsonPrimitive.boolean)
        assertEquals("update_source_url", manualJson["missingConfig"]!!.jsonArray[0].jsonPrimitive.content)
        assertEquals("1.2.0", manualJson["versions"]!!.jsonObject["apkVersion"]?.jsonPrimitive?.content)
    }

    @Test
    fun configuredCheckReportsUpdatesAndFetchFailuresCleanly() {
        val configured = UpdateSourceConfig(manifestUrl = "https://updates.example.invalid/manifest.json")
        val candidate = UpdateCandidate(
            component = AndroidComponentVersions.COMPONENT_AUTOMATION_RESOURCES,
            version = "2026.12.20",
            abi = "arm64-v8a",
            signingFingerprint = "aabbccddeeff0011",
            minCompatibleAppVersion = "1.0.0",
            downloadUrl = "https://updates.example.invalid/res.zip",
            sha256 = validSha,
        )

        val found = AndroidComponentVersionRegistry.checkOnStartup(configured, localVersions) { listOf(candidate) }
        assertEquals(AndroidComponentVersionRegistry.STATUS_UPDATE_AVAILABLE, found.status)
        assertTrue(found.shouldNotifyUser)
        assertEquals("2026.12.20", found.selectedCandidate?.version)

        val startupFail = AndroidComponentVersionRegistry.checkOnStartup(configured, localVersions) {
            throw RuntimeException("network offline")
        }
        assertEquals(AndroidComponentVersionRegistry.STATUS_FETCH_FAILED, startupFail.status)
        assertFalse(startupFail.shouldNotifyUser)

        val manualFail = AndroidComponentVersionRegistry.checkManually(configured, localVersions) {
            throw RuntimeException("network offline")
        }
        assertEquals(AndroidComponentVersionRegistry.STATUS_FETCH_FAILED, manualFail.status)
        assertTrue(manualFail.shouldNotifyUser)
    }
}
