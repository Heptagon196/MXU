package io.github.heptagon196.fgaa.overlay

import io.github.heptagon196.fgaa.OverlayDetectionOrigin
import io.github.heptagon196.fgaa.OverlayRunOutcome
import io.github.heptagon196.fgaa.OverlayStrings

/**
 * Pure JVM-testable session state for the Landscape Split-Pane Workbench (Astra P1 #10/#11/#12 & P2 #18/#21/#23).
 *
 * Preserves unsaved user edits across:
 * - switching between Battle configs and Utility modes
 * - switching between Current Page and Saved Presets tabs
 * - triggering Re-scan (as long as the foreground server stays the same!)
 * - screen rotations and live theme/locale rebinds
 * - failed launches (inline error banner without destroying the draft)
 */
internal class OverlayWorkbenchState {
    private data class DraftKey(val server: String, val mode: String, val presetId: String?)

    /**
     * Keyed by `(server, mode, presetId)` for Battle configs and `(server, mode, null)` for
     * utility modes so each Battle config preserves its own independent edits across switches,
     * rescans, and rotations.
     */
    private val drafts = linkedMapOf<DraftKey, LinkedHashMap<String, Any>>()

    private fun draftKey(server: String, mode: String, presetId: String? = null): DraftKey {
        val normalizedMode = mode.trim()
        val normalizedPreset = if (normalizedMode == "Battle") {
            presetId?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        return DraftKey(server.trim(), normalizedMode, normalizedPreset)
    }

    var resolvedServer: String = "Cn"
        private set
    var foregroundServer: String? = null
        private set
    var activeTab: Int = 0
    var selectedTemplateId: String? = null
    var selectedPresetIndex: Int = -1
    var battleSearchQuery: String = ""
    var detectionOrigin: OverlayDetectionOrigin = OverlayDetectionOrigin.NONE
    var detectedMode: String? = null
    var unsupportedMode: String? = null
    var inlineErrorBanner: String? = null
    var dismissedOutcomeRunId: String? = null

    /** Explicit user opt-in confirmation when `refill_resource == "SQ"` (Astra P1 #10). */
    var sqConfirmed: Boolean = false

    /** Explicit user opt-in confirmation when preset server != foreground server (Astra P1 #12). */
    var serverMismatchConfirmedPresetId: String? = null

    /** True while a timed-out detection task is still cancelling in Rust. */
    var detectionCleanupInFlight: Boolean = false

    /**
     * Synchronizes server context. If the active server changed (e.g. switched from Cn FGO to Jp FGO),
     * clears stale server-specific drafts, search query, and confirmations!
     */
    fun syncServer(nextResolvedServer: String, nextForegroundServer: String?) {
        val serverChanged = resolvedServer != nextResolvedServer
        resolvedServer = nextResolvedServer
        foregroundServer = nextForegroundServer
        if (serverChanged) {
            drafts.clear()
            battleSearchQuery = ""
            sqConfirmed = false
            serverMismatchConfirmedPresetId = null
            inlineErrorBanner = null
        }
    }

    /** Returns the merged draft for `(server, mode, presetId)`, seeding from [hydratedBaseline] on first visit. */
    fun draftFor(
        server: String,
        mode: String,
        hydratedBaseline: Map<String, Any>,
        presetId: String? = null,
    ): MutableMap<String, Any> {
        val key = draftKey(server, mode, presetId)
        val existing = drafts[key]
        if (existing != null) {
            // Merge any newly introduced baseline keys without overwriting edited draft keys.
            for ((k, v) in hydratedBaseline) {
                if (k !in existing) existing[k] = v
            }
            return existing
        }
        val copy = LinkedHashMap<String, Any>(hydratedBaseline.size)
        copy.putAll(hydratedBaseline)
        drafts[key] = copy
        return copy
    }

    fun updateDraftField(
        server: String,
        mode: String,
        fieldKey: String,
        value: Any,
        presetId: String? = null,
    ) {
        val map = drafts.getOrPut(draftKey(server, mode, presetId)) { linkedMapOf() }
        val prev = map[fieldKey]
        map[fieldKey] = value
        if (fieldKey == "refill_resource" && prev != value) {
            // Reset SQ confirmation whenever user switches refill resource away/back to SQ.
            sqConfirmed = false
        }
        inlineErrorBanner = null
    }

    /** Resets Battle limits strictly in the active session draft without touching persisted storage prematurely. */
    fun resetBattleLimitsInDraft(server: String, presetId: String? = null) {
        val map = drafts.getOrPut(draftKey(server, "Battle", presetId)) { linkedMapOf() }
        for (kind in listOf("runs", "mats", "ces")) {
            val boolKey = "should_limit_$kind"
            val numKey = "limit_$kind"
            if (boolKey in map) map[boolKey] = false
            if (numKey in map) map[numKey] = 1L
        }
        inlineErrorBanner = null
    }

    fun clearDraft(server: String, mode: String, presetId: String? = null) {
        drafts.remove(draftKey(server, mode, presetId))
    }

    fun clearAllDrafts() {
        drafts.clear()
        sqConfirmed = false
        serverMismatchConfirmedPresetId = null
    }

    fun isSqSelected(server: String, mode: String, presetId: String? = null): Boolean {
        if (mode != "Battle") return false
        val map = drafts[draftKey(server, mode, presetId)] ?: return false
        return map["refill_resource"] == "SQ"
    }

    fun requiresSqConfirmation(server: String, mode: String, presetId: String? = null): Boolean =
        isSqSelected(server, mode, presetId) && !sqConfirmed

    fun isPresetServerMismatched(presetServer: String?): Boolean {
        val fg = foregroundServer?.trim().orEmpty()
        val preset = presetServer?.trim().orEmpty()
        return fg.isNotEmpty() && preset.isNotEmpty() && fg != preset
    }

    fun canStartPreset(presetId: String, presetServer: String?): Boolean {
        if (detectionCleanupInFlight) return false
        if (presetId.isBlank()) return false
        if (isPresetServerMismatched(presetServer) && serverMismatchConfirmedPresetId != presetId) {
            return false
        }
        return true
    }

    fun canStartCurrentPage(
        server: String,
        mode: String,
        hasSelectedTemplate: Boolean,
        presetId: String? = null,
    ): Boolean {
        if (detectionCleanupInFlight) return false
        if (!hasSelectedTemplate) return false
        if (requiresSqConfirmation(server, mode, presetId)) return false
        return true
    }

    /** Formats the dynamic Start button label (e.g. `开始 · 10 局` when run limit is active — Astra P2 #18). */
    fun formatStartButtonLabel(
        strings: OverlayStrings,
        server: String,
        mode: String,
        presetId: String? = null,
    ): String {
        if (mode == "Battle") {
            val map = drafts[draftKey(server, mode, presetId)]
            val limitEnabled = map?.get("should_limit_runs") == true
            val limitRuns = (map?.get("limit_runs") as? Number)?.toLong() ?: 0L
            if (limitEnabled && limitRuns > 0L) {
                return strings.formatStartWithRuns(limitRuns)
            }
        }
        return strings.start
    }

    fun shouldShowAbnormalOutcome(outcome: OverlayRunOutcome?): Boolean {
        if (outcome == null || !outcome.abnormal) return false
        return outcome.runId != dismissedOutcomeRunId
    }

    fun dismissOutcome(runId: String) {
        dismissedOutcomeRunId = runId
    }
}
