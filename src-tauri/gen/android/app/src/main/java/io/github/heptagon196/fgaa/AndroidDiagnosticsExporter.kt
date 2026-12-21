package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Optional user-selected screenshot metadata/attachment for diagnostics export. */
data class DiagnosticsScreenshotAttachment(
    val width: Int,
    val height: Int,
    val mimeType: String = "image/png",
    val byteLength: Int,
    val sha256: String,
    val base64Data: String? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("width", width)
        put("height", height)
        put("mimeType", mimeType)
        put("byteLength", byteLength)
        put("sha256", sha256)
        if (base64Data != null) put("base64Data", base64Data) else put("base64Data", JsonNull)
    }
}

/** Complete input snapshot used to build a sanitized Android diagnostics bundle. */
data class AndroidDiagnosticsInput(
    val exportedAtWallMs: Long,
    val appVersionName: String,
    val appVersionCode: Int,
    val resourceVersion: String,
    val abi: String,
    val androidSdkInt: Int,
    val androidRelease: String,
    val authorizationMode: String,
    val focusMode: VirtualDisplayFocusMode?,
    val requestedFocusMode: VirtualDisplayFocusMode? = null,
    val focusModeReason: String = "",
    val displayId: Int,
    val captureWidth: Int,
    val captureHeight: Int,
    val captureOrientation: Int,
    val lastFrameAtMs: Long,
    val lastFrameWallMs: Long,
    val frameAgeMs: Long,
    val healthState: CaptureHealthState,
    val recoveryAction: CaptureRecoveryAction,
    val gameTaskState: String = "",
    val taskPhase: String = "idle",
    val stopReason: String = "",
    val screensaverActive: Boolean = false,
    val tapTelemetry: TapTelemetrySummary,
    val includeScreenshot: Boolean = false,
    val screenshot: DiagnosticsScreenshotAttachment? = null,
    val extraMetadata: Map<String, String> = emptyMap(),
    val localShizukuCaptureTier: String = "NONE",
    val overlayHostType: String = "NONE",
    val foregroundAppGuardState: String = "DISABLED",
)

/**
 * Redaction & exclusion rules ensuring exported diagnostics NEVER leak account tokens,
 * credentials, cookies, or battle config library dumps.
 */
object DiagnosticsSanitizer {
    private const val MAX_TEXT_LENGTH = 1024
    private const val REDACTED = "[REDACTED]"

    private val FORBIDDEN_KEY_FRAGMENTS = listOf(
        "token",
        "auth",
        "secret",
        "password",
        "passwd",
        "cookie",
        "credential",
        "apikey",
        "api_key",
        "access_key",
        "session_key",
        "bearer",
        "account",
        "battle_library",
        "battlelibrary",
        "battle_config",
        "battleconfig",
        "config_library",
        "configlibrary",
        "autoskill",
        "chaldea_dump",
        "fgaa_chaldea",
        "fgaa_party_editor",
        "friend_names",
    )

    private val FORBIDDEN_PAYLOAD_MARKERS = listOf(
        "\"battleConfig\"",
        "\"battle_config\"",
        "\"battle_library\"",
        "\"autoskill_cmd\"",
        "\"fgaa_chaldea\"",
        "\"fgaa_party_editor\"",
        "\"access_token\"",
        "\"refresh_token\"",
        "\"session_token\"",
    )

    private val BEARER_REGEX = Regex("(?i)\\bBearer\\s+[A-Za-z0-9._~+/=-]+")
    private val JWT_REGEX = Regex("\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b")
    private val KV_SECRET_REGEX = Regex(
        "(?i)\\b(token|access_token|refresh_token|auth_token|password|passwd|secret|cookie|authorization|api[_-]?key|session[_-]?key)([\"']?\\s*[:=]\\s*[\"']?)[^\\s,;\"'&}]+([\"']?)",
    )

    fun isForbiddenKey(key: String): Boolean {
        val lower = key.trim().lowercase()
        return FORBIDDEN_KEY_FRAGMENTS.any { lower.contains(it) }
    }

    fun sanitizeText(raw: String?): String {
        if (raw.isNullOrEmpty()) return ""
        val trimmed = raw.trim()
        if (FORBIDDEN_PAYLOAD_MARKERS.any { trimmed.contains(it, ignoreCase = true) }) {
            return "[REDACTED_CONFIG_OR_CREDENTIAL_PAYLOAD]"
        }
        var sanitized = BEARER_REGEX.replace(trimmed, "Bearer $REDACTED")
        sanitized = JWT_REGEX.replace(sanitized, REDACTED)
        sanitized = KV_SECRET_REGEX.replace(sanitized) { match ->
            "${match.groupValues[1]}${match.groupValues[2]}$REDACTED${match.groupValues[3]}"
        }
        return if (sanitized.length > MAX_TEXT_LENGTH) {
            sanitized.take(MAX_TEXT_LENGTH) + "..."
        } else {
            sanitized
        }
    }

    fun sanitizeMetadata(extra: Map<String, String>): Map<String, String> {
        val result = LinkedHashMap<String, String>()
        for ((k, v) in extra) {
            if (k.isBlank() || isForbiddenKey(k)) continue
            result[k] = sanitizeText(v)
        }
        return result
    }
}

/**
 * Builds a structured, sanitized Android diagnostics JSON payload per docs/phase3-android-runtime.md:
 * includes app & resource versions, ABI, Android version, authorization mode, virtual display focus
 * mode, capture dimensions & orientation, last frame timestamp/age & health state, task phase & stop
 * reason, tap telemetry summary, and opt-in user-selected screenshot attachment.
 * Explicitly excludes account tokens, credentials, and battle config libraries.
 */
object AndroidDiagnosticsExporter {
    const val PROTOCOL_VERSION = 1
    const val EXPORT_KIND = "fgaa_android_diagnostics"

    fun buildJson(input: AndroidDiagnosticsInput): JsonObject {
        val screenshot = if (input.includeScreenshot) input.screenshot else null
        val attachScreenshot = screenshot != null
        val safeMeta = DiagnosticsSanitizer.sanitizeMetadata(input.extraMetadata)

        return buildJsonObject {
            put("protocol", PROTOCOL_VERSION)
            put("kind", EXPORT_KIND)
            put("exportedAtWallMs", input.exportedAtWallMs)
            put("app", buildJsonObject {
                put("versionName", DiagnosticsSanitizer.sanitizeText(input.appVersionName))
                put("versionCode", input.appVersionCode)
                put("resourceVersion", DiagnosticsSanitizer.sanitizeText(input.resourceVersion))
            })
            put("runtime", buildJsonObject {
                put("abi", DiagnosticsSanitizer.sanitizeText(input.abi))
                put("androidSdkInt", input.androidSdkInt)
                put("androidRelease", DiagnosticsSanitizer.sanitizeText(input.androidRelease))
                put("authorizationMode", DiagnosticsSanitizer.sanitizeText(input.authorizationMode))
                put("localShizukuCaptureTier", DiagnosticsSanitizer.sanitizeText(input.localShizukuCaptureTier))
                put("overlayHostType", DiagnosticsSanitizer.sanitizeText(input.overlayHostType))
                put("foregroundAppGuardState", DiagnosticsSanitizer.sanitizeText(input.foregroundAppGuardState))
                if (input.focusMode != null) put("focusMode", input.focusMode.name) else put("focusMode", JsonNull)
                if (input.requestedFocusMode != null) put("requestedFocusMode", input.requestedFocusMode.name) else put("requestedFocusMode", JsonNull)
                put("focusModeReason", DiagnosticsSanitizer.sanitizeText(input.focusModeReason))
            })
            put("capture", buildJsonObject {
                put("displayId", input.displayId)
                put("width", input.captureWidth)
                put("height", input.captureHeight)
                put("orientation", input.captureOrientation)
                put("lastFrameAtMs", input.lastFrameAtMs)
                put("lastFrameWallMs", input.lastFrameWallMs)
                put("frameAgeMs", input.frameAgeMs)
                put("healthState", input.healthState.name)
                put("recoveryAction", input.recoveryAction.name)
                put("gameTaskState", DiagnosticsSanitizer.sanitizeText(input.gameTaskState))
            })
            put("task", buildJsonObject {
                put("phase", DiagnosticsSanitizer.sanitizeText(input.taskPhase))
                put("stopReason", DiagnosticsSanitizer.sanitizeText(input.stopReason))
            })
            put("screensaver", buildJsonObject {
                put("active", input.screensaverActive)
            })
            put("tapTelemetry", input.tapTelemetry.toJson())
            put("screenshotIncluded", attachScreenshot)
            put("screenshot", screenshot?.toJson() ?: JsonNull)
            put("metadata", buildJsonObject {
                safeMeta.forEach { (k, v) -> put(k, v) }
            })
            put("redactionPolicy", "excludes_tokens_credentials_and_config_libraries")
        }
    }
}
