package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Independent component versions tracked on Android per docs/phase3-android-runtime.md §M5. */
data class AndroidComponentVersions(
    val apkVersion: String,
    val apkVersionCode: Int,
    val abi: String,
    val signingFingerprint: String,
    val maaRuntimeVersion: String,
    val automationResourceVersion: String,
    val chaldeaDataVersion: String,
) {
    fun currentVersionFor(component: String): String? = when (component.lowercase()) {
        COMPONENT_APK -> apkVersion
        COMPONENT_MAA_RUNTIME -> maaRuntimeVersion
        COMPONENT_AUTOMATION_RESOURCES -> automationResourceVersion
        COMPONENT_CHALDEA_DATA -> chaldeaDataVersion
        else -> null
    }

    fun toJson(): JsonObject = buildJsonObject {
        put("apkVersion", apkVersion)
        put("apkVersionCode", apkVersionCode)
        put("abi", abi)
        put("signingFingerprint", signingFingerprint)
        put("maaRuntimeVersion", maaRuntimeVersion)
        put("automationResourceVersion", automationResourceVersion)
        put("chaldeaDataVersion", chaldeaDataVersion)
    }

    companion object {
        const val COMPONENT_APK = "apk"
        const val COMPONENT_MAA_RUNTIME = "maa_runtime"
        const val COMPONENT_AUTOMATION_RESOURCES = "automation_resources"
        const val COMPONENT_CHALDEA_DATA = "chaldea_data"
    }
}

/** Update source configuration; blank/null URL means unconfigured. */
data class UpdateSourceConfig(
    val manifestUrl: String? = null,
    val channel: String = "stable",
) {
    val isConfigured: Boolean
        get() = !manifestUrl.isNullOrBlank()
}

/** Single candidate advertised by an update manifest. */
data class UpdateCandidate(
    val component: String,
    val version: String,
    val abi: String,
    val signingFingerprint: String? = null,
    val minCompatibleAppVersion: String,
    val maxCompatibleAppVersion: String? = null,
    val downloadUrl: String,
    val sha256: String,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("component", component)
        put("version", version)
        put("abi", abi)
        if (signingFingerprint != null) put("signingFingerprint", signingFingerprint) else put("signingFingerprint", JsonNull)
        put("minCompatibleAppVersion", minCompatibleAppVersion)
        if (maxCompatibleAppVersion != null) put("maxCompatibleAppVersion", maxCompatibleAppVersion) else put("maxCompatibleAppVersion", JsonNull)
        put("downloadUrl", downloadUrl)
        put("sha256", sha256.lowercase())
    }
}

/** Detailed reason a candidate was rejected during compatibility filtering. */
data class RejectedUpdateCandidate(
    val version: String,
    val reason: String,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("version", version)
        put("reason", reason)
    }
}

/** Result of evaluating candidates against local ABI, signing fingerprint, and compatible app range. */
data class CandidateSelectionResult(
    val status: String,
    val selected: UpdateCandidate?,
    val rejected: List<RejectedUpdateCandidate>,
)

/** Result of checking for updates at startup (silent when unconfigured) or manually (explanatory). */
data class UpdateCheckResult(
    val status: String,
    val shouldNotifyUser: Boolean,
    val missingConfig: List<String>,
    val message: String,
    val selectedCandidate: UpdateCandidate? = null,
    val rejectedCandidates: List<RejectedUpdateCandidate> = emptyList(),
    val versions: AndroidComponentVersions,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("status", status)
        put("shouldNotifyUser", shouldNotifyUser)
        put("missingConfig", JsonArray(missingConfig.map { JsonPrimitive(it) }))
        put("message", message)
        put("selectedCandidate", selectedCandidate?.toJson() ?: JsonNull)
        put("rejectedCandidates", JsonArray(rejectedCandidates.map { it.toJson() }))
        put("versions", versions.toJson())
    }
}

/**
 * Independent component version registry & update selection policy:
 * - Tracks APK, ABI, signing fingerprint, Maa runtime, automation resources, and Chaldea data independently.
 * - Selects candidates strictly matching ABI, signing fingerprint, and compatible app version range.
 * - Stays completely silent on startup when no update source is configured (`unconfigured_silent`),
 *   while explaining the missing configuration on manual checks (`unconfigured`).
 */
object AndroidComponentVersionRegistry {
    const val STATUS_UNCONFIGURED_SILENT = "unconfigured_silent"
    const val STATUS_UNCONFIGURED = "unconfigured"
    const val STATUS_UPDATE_AVAILABLE = "update_available"
    const val STATUS_UP_TO_DATE = "up_to_date"
    const val STATUS_NO_COMPATIBLE_CANDIDATE = "no_compatible_candidate"
    const val STATUS_FETCH_FAILED = "fetch_failed"

    fun normalizeFingerprint(raw: String?): String =
        raw.orEmpty().trim().replace(":", "").lowercase()

    fun selectCandidate(
        local: AndroidComponentVersions,
        candidates: List<UpdateCandidate>,
        component: String = AndroidComponentVersions.COMPONENT_AUTOMATION_RESOURCES,
    ): CandidateSelectionResult {
        val localFp = normalizeFingerprint(local.signingFingerprint)
        val rejected = mutableListOf<RejectedUpdateCandidate>()
        val compatible = mutableListOf<UpdateCandidate>()

        for (candidate in candidates) {
            if (!candidate.component.equals(component, ignoreCase = true)) continue

            val abiMatch = candidate.abi.equals(local.abi, ignoreCase = true) ||
                candidate.abi.equals("any", ignoreCase = true) ||
                candidate.abi.equals("noarch", ignoreCase = true)
            if (!abiMatch) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "abi_mismatch:${candidate.abi}"))
                continue
            }

            val requireSignature = component.equals(AndroidComponentVersions.COMPONENT_APK, ignoreCase = true) ||
                !candidate.signingFingerprint.isNullOrBlank()
            if (requireSignature) {
                val candFp = normalizeFingerprint(candidate.signingFingerprint)
                if (localFp.isEmpty() || candFp.isEmpty() || candFp != localFp) {
                    rejected.add(RejectedUpdateCandidate(candidate.version, "signature_mismatch"))
                    continue
                }
            }

            val minValid = runCatching { SemVer.compare(local.apkVersion, candidate.minCompatibleAppVersion) }.getOrNull()
            if (minValid == null) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "invalid_min_app_version"))
                continue
            }
            if (minValid < 0) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "app_version_below_min:${candidate.minCompatibleAppVersion}"))
                continue
            }

            if (candidate.maxCompatibleAppVersion != null) {
                val maxValid = runCatching { SemVer.compare(local.apkVersion, candidate.maxCompatibleAppVersion) }.getOrNull()
                if (maxValid == null) {
                    rejected.add(RejectedUpdateCandidate(candidate.version, "invalid_max_app_version"))
                    continue
                }
                if (maxValid > 0) {
                    rejected.add(RejectedUpdateCandidate(candidate.version, "app_version_above_max:${candidate.maxCompatibleAppVersion}"))
                    continue
                }
            }

            if (!StorageBoundaryPolicy.isValidSha256(candidate.sha256)) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "invalid_sha256"))
                continue
            }
            if (candidate.downloadUrl.isBlank()) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "missing_download_url"))
                continue
            }
            if (SemVer.parse(candidate.version) == null) {
                rejected.add(RejectedUpdateCandidate(candidate.version, "invalid_candidate_version"))
                continue
            }

            compatible.add(candidate)
        }

        if (compatible.isEmpty()) {
            return CandidateSelectionResult(
                status = STATUS_NO_COMPATIBLE_CANDIDATE,
                selected = null,
                rejected = rejected,
            )
        }

        val best = compatible.maxWith { a, b -> SemVer.compare(a.version, b.version) }
        val currentVersion = local.currentVersionFor(component)
        val isNewer = if (currentVersion.isNullOrBlank() || SemVer.parse(currentVersion) == null) {
            true
        } else {
            SemVer.compare(best.version, currentVersion) > 0
        }

        return CandidateSelectionResult(
            status = if (isNewer) STATUS_UPDATE_AVAILABLE else STATUS_UP_TO_DATE,
            selected = if (isNewer) best else null,
            rejected = rejected,
        )
    }

    /** Startup update check: stays silent without error banner when update source is unconfigured. */
    fun checkOnStartup(
        source: UpdateSourceConfig,
        local: AndroidComponentVersions,
        component: String = AndroidComponentVersions.COMPONENT_AUTOMATION_RESOURCES,
        fetchCandidates: () -> List<UpdateCandidate> = { emptyList() },
    ): UpdateCheckResult {
        if (!source.isConfigured) {
            return UpdateCheckResult(
                status = STATUS_UNCONFIGURED_SILENT,
                shouldNotifyUser = false,
                missingConfig = listOf("update_source_url"),
                message = "",
                versions = local,
            )
        }
        return runConfiguredCheck(local, component, manual = false, fetchCandidates = fetchCandidates)
    }

    /** Manual update check: explains missing configuration clearly when update source is unconfigured. */
    fun checkManually(
        source: UpdateSourceConfig,
        local: AndroidComponentVersions,
        component: String = AndroidComponentVersions.COMPONENT_AUTOMATION_RESOURCES,
        fetchCandidates: () -> List<UpdateCandidate> = { emptyList() },
    ): UpdateCheckResult {
        if (!source.isConfigured) {
            return UpdateCheckResult(
                status = STATUS_UNCONFIGURED,
                shouldNotifyUser = true,
                missingConfig = listOf("update_source_url"),
                message = "Update source is not configured; set an update manifest URL before checking manually",
                versions = local,
            )
        }
        return runConfiguredCheck(local, component, manual = true, fetchCandidates = fetchCandidates)
    }

    private fun runConfiguredCheck(
        local: AndroidComponentVersions,
        component: String,
        manual: Boolean,
        fetchCandidates: () -> List<UpdateCandidate>,
    ): UpdateCheckResult {
        val candidates = try {
            fetchCandidates()
        } catch (error: Exception) {
            return UpdateCheckResult(
                status = STATUS_FETCH_FAILED,
                shouldNotifyUser = manual,
                missingConfig = emptyList(),
                message = error.message ?: "Unable to fetch update manifest",
                versions = local,
            )
        }
        val selection = selectCandidate(local, candidates, component)
        val message = when (selection.status) {
            STATUS_UPDATE_AVAILABLE -> "Update available for $component: ${selection.selected?.version}"
            STATUS_UP_TO_DATE -> "Component $component is up to date"
            else -> "No compatible update candidate matched ABI ${local.abi}, signature, and app version ${local.apkVersion}"
        }
        return UpdateCheckResult(
            status = selection.status,
            shouldNotifyUser = manual || selection.status == STATUS_UPDATE_AVAILABLE,
            missingConfig = emptyList(),
            message = message,
            selectedCandidate = selection.selected,
            rejectedCandidates = selection.rejected,
            versions = local,
        )
    }
}
