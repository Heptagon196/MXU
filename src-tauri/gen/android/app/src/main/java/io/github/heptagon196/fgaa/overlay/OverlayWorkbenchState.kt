package io.github.heptagon196.fgaa.overlay

import io.github.heptagon196.fgaa.OverlayDetectionOrigin
import io.github.heptagon196.fgaa.OverlayRunOutcome
import io.github.heptagon196.fgaa.OverlayStrings

/** Pure JVM-testable visibility policy for the workbench top tab bar & empty preset message (O-P1-3). */
internal object OverlayTabBarPolicy {
    /** Hide top dual-tab bar when 0 saved presets exist so single-mode workbench reclaims ~52dp. */
    fun shouldShowTabs(presetCount: Int): Boolean = presetCount > 0

    /** Distinguish connected empty presets (`暂无预设任务`) from disconnected state (`请先在 FGAA 首页连接设备…`). */
    fun emptyPresetsMessage(canDetect: Boolean, strings: OverlayStrings): String =
        if (canDetect) strings.noSavedPresets else strings.noPresets
}

/** Pure JVM-testable server & detail badge deduplication policy for Saved Presets (O-P1-3). */
internal object OverlayPresetBadgePolicy {
    /**
     * Show per-row server badge in the sidebar ONLY when cross-server mismatched or when
     * presets span multiple distinct servers; single-server normal mode shows server once (right top bar).
     */
    fun shouldShowSidebarServerBadge(
        presetServer: String?,
        mismatched: Boolean,
        distinctPresetServerCount: Int,
    ): Boolean {
        if (presetServer.isNullOrBlank()) return false
        return mismatched || distinctPresetServerCount > 1
    }

    /**
     * Builds preset detail badges excluding duplicate server tags (already shown in the right header)
     * and any badge already present verbatim in the subtitle.
     */
    fun buildDetailBadges(
        isRecent: Boolean,
        recentTag: String,
        modeDisplayName: String?,
        rawBadges: List<String>,
        presetServerDisplay: String?,
        subtitle: String?,
    ): List<String> {
        val subtitleTrimmed = subtitle?.trim().orEmpty()
        val subtitleParts = if (subtitleTrimmed.isEmpty()) {
            emptySet()
        } else {
            subtitleTrimmed.split("·").map { it.trim() }.filter { it.isNotEmpty() }.toSet() + subtitleTrimmed
        }
        return buildList {
            if (isRecent && recentTag.isNotBlank()) add(recentTag)
            modeDisplayName?.trim()?.takeIf { it.isNotEmpty() && it !in this }?.let(::add)
            for (raw in rawBadges) {
                val clean = raw.trim()
                if (clean.isEmpty()) continue
                if (!presetServerDisplay.isNullOrBlank() && clean == presetServerDisplay.trim()) continue
                if (clean in subtitleParts) continue
                if (clean !in this) add(clean)
            }
        }
    }
}

/** Pure JVM-testable visibility policy for the left-pane detection status strip (O-P0-2). */
internal object OverlayDetectionStripPolicy {
    /**
     * Show the status strip ONLY for explicit mode recognition (`EXPLICIT_MODE`) or unsupported
     * screens (`UNSUPPORTED_MODE`). Hide on `FALLBACK_BATTLE` and `NONE` (failure/cancel/timeout)
     * to avoid duplicate `"Current Page"` noise and free vertical space for battle configs.
     */
    fun shouldShow(
        detectionOrigin: OverlayDetectionOrigin,
        detectedMode: String?,
        unsupportedMode: String? = null,
    ): Boolean = when (detectionOrigin) {
        OverlayDetectionOrigin.EXPLICIT_MODE -> !detectedMode.isNullOrBlank()
        OverlayDetectionOrigin.UNSUPPORTED_MODE -> true
        OverlayDetectionOrigin.FALLBACK_BATTLE,
        OverlayDetectionOrigin.TIMED_OUT,
        OverlayDetectionOrigin.FAILED,
        OverlayDetectionOrigin.CANCELLED,
        OverlayDetectionOrigin.NONE,
        -> false
    }
}

/** Pure JVM-testable ordering & initial-panel policy for the left-pane utility list (O-P0-2). */
internal object OverlayUtilityListPolicy {
    val UTILITY_MODE_ORDER: List<String> = listOf(
        "FP",
        "Lottery",
        "PresentBox",
        "CEBomb",
        "ServantLevel",
        "SupportImageMaker",
    )

    fun sortRank(mode: String): Int {
        if (mode == "SupportImageMaker") return Int.MAX_VALUE
        val idx = UTILITY_MODE_ORDER.indexOf(mode)
        return if (idx >= 0) idx else UTILITY_MODE_ORDER.size
    }

    fun <T> orderUtilities(items: List<T>, modeOf: (T) -> String): List<T> =
        items.sortedBy { sortRank(modeOf(it)) }

    /**
     * Keeps the utility list collapsed behind the single-row footer entry by default so Battle
     * configs get maximum list height, while automatically opening utilities when `EXPLICIT_MODE`
     * (or an explicit utility selection) targets a non-Battle tool, or when no Battle configs exist.
     */
    fun shouldOpenUtilityPanelInitially(
        detectionOrigin: OverlayDetectionOrigin,
        selectedTemplateMode: String?,
        hasBattleConfigs: Boolean,
        hasUtilityTemplates: Boolean,
    ): Boolean {
        if (!hasUtilityTemplates) return false
        val normalizedMode = selectedTemplateMode?.trim().orEmpty()
        if (normalizedMode.isNotEmpty() && normalizedMode != "Battle") return true
        if (detectionOrigin == OverlayDetectionOrigin.EXPLICIT_MODE &&
            normalizedMode.isNotEmpty() &&
            normalizedMode != "Battle"
        ) {
            return true
        }
        return !hasBattleConfigs
    }
}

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
    private val moreConditionsExpandedOverrides = linkedMapOf<DraftKey, Boolean>()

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
    var utilityPanelExpanded: Boolean = false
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
            moreConditionsExpandedOverrides.clear()
            battleSearchQuery = ""
            utilityPanelExpanded = false
            sqConfirmed = false
            serverMismatchConfirmedPresetId = null
            inlineErrorBanner = null
        }
    }

    fun syncInitialUtilityPanelState(
        selectedTemplateMode: String?,
        hasBattleConfigs: Boolean,
        hasUtilityTemplates: Boolean,
    ) {
        utilityPanelExpanded = OverlayUtilityListPolicy.shouldOpenUtilityPanelInitially(
            detectionOrigin = detectionOrigin,
            selectedTemplateMode = selectedTemplateMode,
            hasBattleConfigs = hasBattleConfigs,
            hasUtilityTemplates = hasUtilityTemplates,
        )
    }

    fun moreConditionsExpandedOverride(server: String, presetId: String? = null): Boolean? =
        moreConditionsExpandedOverrides[draftKey(server, "Battle", presetId)]

    fun setMoreConditionsExpandedOverride(
        server: String,
        expanded: Boolean,
        presetId: String? = null,
    ) {
        moreConditionsExpandedOverrides[draftKey(server, "Battle", presetId)] = expanded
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
        val key = draftKey(server, mode, presetId)
        drafts.remove(key)
        moreConditionsExpandedOverrides.remove(key)
    }

    fun clearAllDrafts() {
        drafts.clear()
        moreConditionsExpandedOverrides.clear()
        utilityPanelExpanded = false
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

    /**
     * Formats the dynamic Start button label:
     * - Shows `准备中…` while timed-out detection cleanup is still in flight (O-P1-5).
     * - Shows `开始 · N 局` when Battle run limit is active (Astra P2 #18).
     */
    fun formatStartButtonLabel(
        strings: OverlayStrings,
        server: String,
        mode: String,
        presetId: String? = null,
    ): String {
        if (detectionCleanupInFlight) return strings.preparing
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

    /** Formats the Saved Presets Start button label, surfacing `准备中…` while detection cleanup is in flight (O-P1-5). */
    fun formatPresetStartButtonLabel(strings: OverlayStrings): String =
        if (detectionCleanupInFlight) strings.preparing else strings.start

    fun shouldShowAbnormalOutcome(outcome: OverlayRunOutcome?): Boolean {
        if (outcome == null || !outcome.abnormal) return false
        return outcome.runId != dismissedOutcomeRunId
    }

    fun dismissOutcome(runId: String) {
        dismissedOutcomeRunId = runId
    }
}
