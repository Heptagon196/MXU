package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.*
import org.junit.Test

class AndroidDiagnosticsExporterTest {
    private fun baseInput(
        includeScreenshot: Boolean = false,
        screenshot: DiagnosticsScreenshotAttachment? = null,
        stopReason: String = "",
        extraMetadata: Map<String, String> = emptyMap(),
    ): AndroidDiagnosticsInput {
        val collector = TapTelemetryCollector(capacity = 16)
        collector.recordSample(
            displayId = 15,
            contact = 0,
            connectionMode = TapConnectionMode.VIRTUAL_CONFIRMED,
            focusState = TapFocusState.CONFIRMED_FOCUSED,
            timingMode = TapTimingMode.BASELINE,
            gestureKind = TapGestureKind.SHORT_TAP,
            pressDownToUpMs = 100L,
            pressUpToFrameChangeMs = 45L,
            renderFps = 60.0,
            captureFps = 20.0,
            recordedAtMs = 5000L,
        )
        return AndroidDiagnosticsInput(
            exportedAtWallMs = 1_735_000_000_000L,
            appVersionName = "1.2.3",
            appVersionCode = 123,
            resourceVersion = "2026.12.19-cn",
            abi = "arm64-v8a",
            androidSdkInt = 34,
            androidRelease = "14",
            authorizationMode = "shizuku_virtual_display",
            focusMode = VirtualDisplayFocusMode.CONFIRMED,
            requestedFocusMode = VirtualDisplayFocusMode.REQUESTED,
            focusModeReason = "independent_focus_confirmed",
            displayId = 15,
            captureWidth = 1280,
            captureHeight = 720,
            captureOrientation = 1,
            lastFrameAtMs = 5000L,
            lastFrameWallMs = 1_734_999_999_500L,
            frameAgeMs = 500L,
            healthState = CaptureHealthState.HEALTHY_ACTIVE,
            recoveryAction = CaptureRecoveryAction.NONE,
            gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
            taskPhase = "running",
            stopReason = stopReason,
            screensaverActive = false,
            tapTelemetry = collector.summary(),
            includeScreenshot = includeScreenshot,
            screenshot = screenshot,
            extraMetadata = extraMetadata,
        )
    }

    @Test
    fun exportsRequiredStructuredFieldsAndRespectsScreenshotOptIn() {
        val shot = DiagnosticsScreenshotAttachment(
            width = 1280,
            height = 720,
            mimeType = "image/png",
            byteLength = 4096,
            sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            base64Data = "iVBORw0KGgo=",
        )

        // Opt-out (default): screenshot MUST NOT be attached even when provided.
        val withoutShot = AndroidDiagnosticsExporter.buildJson(baseInput(includeScreenshot = false, screenshot = shot))
        assertEquals(1, withoutShot["protocol"]?.jsonPrimitive?.int)
        assertEquals("fgaa_android_diagnostics", withoutShot["kind"]?.jsonPrimitive?.content)
        assertEquals("1.2.3", withoutShot["app"]!!.jsonObject["versionName"]?.jsonPrimitive?.content)
        assertEquals("2026.12.19-cn", withoutShot["app"]!!.jsonObject["resourceVersion"]?.jsonPrimitive?.content)
        assertEquals("arm64-v8a", withoutShot["runtime"]!!.jsonObject["abi"]?.jsonPrimitive?.content)
        assertEquals(34, withoutShot["runtime"]!!.jsonObject["androidSdkInt"]?.jsonPrimitive?.int)
        assertEquals("shizuku_virtual_display", withoutShot["runtime"]!!.jsonObject["authorizationMode"]?.jsonPrimitive?.content)
        assertEquals("CONFIRMED", withoutShot["runtime"]!!.jsonObject["focusMode"]?.jsonPrimitive?.content)
        assertEquals(1280, withoutShot["capture"]!!.jsonObject["width"]?.jsonPrimitive?.int)
        assertEquals(720, withoutShot["capture"]!!.jsonObject["height"]?.jsonPrimitive?.int)
        assertEquals(1, withoutShot["capture"]!!.jsonObject["orientation"]?.jsonPrimitive?.int)
        assertEquals("HEALTHY_ACTIVE", withoutShot["capture"]!!.jsonObject["healthState"]?.jsonPrimitive?.content)
        assertEquals(500L, withoutShot["capture"]!!.jsonObject["frameAgeMs"]?.jsonPrimitive?.long)
        assertEquals("running", withoutShot["task"]!!.jsonObject["phase"]?.jsonPrimitive?.content)
        assertEquals(1, withoutShot["tapTelemetry"]!!.jsonObject["sampleCount"]?.jsonPrimitive?.int)
        assertFalse(withoutShot["screenshotIncluded"]!!.jsonPrimitive.boolean)
        assertEquals(JsonNull, withoutShot["screenshot"])

        // Opt-in: screenshot metadata and data are attached.
        val withShot = AndroidDiagnosticsExporter.buildJson(baseInput(includeScreenshot = true, screenshot = shot))
        assertTrue(withShot["screenshotIncluded"]!!.jsonPrimitive.boolean)
        assertEquals(4096, withShot["screenshot"]!!.jsonObject["byteLength"]?.jsonPrimitive?.int)
        assertEquals("image/png", withShot["screenshot"]!!.jsonObject["mimeType"]?.jsonPrimitive?.content)
    }

    @Test
    fun redactsTokensCredentialsAndExcludesBattleConfigLibraryDumps() {
        val raw = AndroidDiagnosticsExporter.buildJson(
            baseInput(
                stopReason = "Request failed with Bearer superSecretBearer123 and token=abc999 and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signatureVal123",
                extraMetadata = mapOf(
                    "deviceModel" to "Pixel 8",
                    "accountToken" to "secret-account-token",
                    "authHeader" to "Bearer xyz",
                    "cookie" to "sid=123",
                    "battle_library" to "{\"entries\":[]}",
                    "battleConfig" to "{\"autoskill_cmd\":\"a1\"}",
                    "fgaa_party_editor" to "{\"version\":1}",
                    "notes" to "password=hunter2",
                ),
            ),
        )

        val serialized = raw.toString()
        assertFalse("Bearer token leaked", serialized.contains("superSecretBearer123"))
        assertFalse("Inline token leaked", serialized.contains("abc999"))
        assertFalse("JWT leaked", serialized.contains("signatureVal123"))
        assertFalse("Account token leaked", serialized.contains("secret-account-token"))
        assertFalse("Cookie leaked", serialized.contains("sid=123"))
        assertFalse("Password leaked", serialized.contains("hunter2"))
        assertFalse("Battle library leaked", serialized.contains("battle_library"))
        assertFalse("Battle config leaked", serialized.contains("autoskill_cmd"))
        assertFalse("Party editor dump leaked", serialized.contains("fgaa_party_editor"))

        val meta = raw["metadata"]!!.jsonObject
        assertEquals("Pixel 8", meta["deviceModel"]?.jsonPrimitive?.content)
        assertEquals("password=[REDACTED]", meta["notes"]?.jsonPrimitive?.content)
        assertFalse("accountToken" in meta)
        assertFalse("battle_library" in meta)
        assertFalse("battleConfig" in meta)

        // Embedded JSON battle config inside stopReason is completely replaced.
        val dumpPayload = AndroidDiagnosticsExporter.buildJson(
            baseInput(stopReason = "{\"battleConfig\":{\"autoskill_cmd\":\"a1,b2\"}}"),
        )
        assertEquals("[REDACTED_CONFIG_OR_CREDENTIAL_PAYLOAD]", dumpPayload["task"]!!.jsonObject["stopReason"]?.jsonPrimitive?.content)

        // JSON-formatted key-value secrets (quoted keys) are also redacted, and fgaa_chaldea / friend_names keys excluded.
        val jsonSecrets = AndroidDiagnosticsExporter.buildJson(
            baseInput(
                stopReason = "error: {\"password\":\"hunter2\",\"secret\":\"xyz987\",\"token\":\"abc123\"}",
                extraMetadata = mapOf(
                    "fgaa_chaldea" to "{\"version\":1}",
                    "friend_names" to "Alice,Bob",
                    "safeTag" to "ok",
                ),
            ),
        )
        val jsonSecretsText = jsonSecrets.toString()
        assertFalse("JSON password leaked", jsonSecretsText.contains("hunter2"))
        assertFalse("JSON secret leaked", jsonSecretsText.contains("xyz987"))
        assertFalse("JSON token leaked", jsonSecretsText.contains("abc123"))
        assertFalse("fgaa_chaldea leaked", jsonSecretsText.contains("fgaa_chaldea"))
        assertFalse("friend_names leaked", jsonSecretsText.contains("Alice,Bob"))
        assertEquals("ok", jsonSecrets["metadata"]!!.jsonObject["safeTag"]?.jsonPrimitive?.content)
    }

    @Test
    fun exportsLocalShizukuAuthorizationModeAndRuntimeFields() {
        val localShizukuInput = baseInput().copy(
            authorizationMode = "shizuku_local_display",
            focusMode = null,
            requestedFocusMode = null,
            displayId = 0,
            localShizukuCaptureTier = LocalShizukuCaptureTier.MIRROR_SURFACE.name,
            overlayHostType = OverlayHostType.APPLICATION_OVERLAY.name,
            foregroundAppGuardState = ForegroundAppGuardState.MATCHED.name,
        )
        val json = AndroidDiagnosticsExporter.buildJson(localShizukuInput)
        val runtime = json["runtime"]!!.jsonObject
        assertEquals("shizuku_local_display", runtime["authorizationMode"]?.jsonPrimitive?.content)
        assertEquals("MIRROR_SURFACE", runtime["localShizukuCaptureTier"]?.jsonPrimitive?.content)
        assertEquals("APPLICATION_OVERLAY", runtime["overlayHostType"]?.jsonPrimitive?.content)
        assertEquals("MATCHED", runtime["foregroundAppGuardState"]?.jsonPrimitive?.content)
        assertEquals(0, json["capture"]!!.jsonObject["displayId"]?.jsonPrimitive?.int)
    }
}
