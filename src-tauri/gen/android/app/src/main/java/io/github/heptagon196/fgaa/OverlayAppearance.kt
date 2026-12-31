package io.github.heptagon196.fgaa

import android.content.Context
import android.content.res.Configuration
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/**
 * Semantic color palette synchronized from MXU's active theme CSS variables,
 * with FGAA Deepsea light/dark defaults for cold starts before WebView mount.
 */
internal data class OverlayColors(
    val bgPrimary: Int,
    val bgSecondary: Int,
    val bgTertiary: Int,
    val bgHover: Int,
    val textPrimary: Int,
    val textSecondary: Int,
    val textMuted: Int,
    val border: Int,
    val accent: Int,
    val onAccent: Int,
    val error: Int,
    val warning: Int,
    val success: Int,
) {
    /** Readable foreground tint for accent text/icons placed on [bgSecondary]. */
    val accentText: Int
        get() = OverlayColorMath.readableTint(accent, bgSecondary, textPrimary)

    /** Subtle translucent accent wash for selected cards and soft icon wells. */
    val accentLight: Int
        get() = OverlayColorMath.blend(accent, bgSecondary, 0.14f)

    /** Soft tinted background for warning states (e.g. armed stop-after-run). */
    val warningSoft: Int
        get() = OverlayColorMath.blend(warning, bgSecondary, 0.16f)

    /** Soft tinted background for destructive/error actions. */
    val errorSoft: Int
        get() = OverlayColorMath.blend(error, bgSecondary, 0.15f)

    /** Soft tinted background for positive/connected states. */
    val successSoft: Int
        get() = OverlayColorMath.blend(success, bgSecondary, 0.14f)

    companion object {
        val DEFAULT_LIGHT = OverlayColors(
            bgPrimary = 0xFFF6F7F9.toInt(),
            bgSecondary = 0xFFFFFFFF.toInt(),
            bgTertiary = 0xFFEDF0F4.toInt(),
            bgHover = 0xFFE1E6ED.toInt(),
            textPrimary = 0xFF1B2532.toInt(),
            textSecondary = 0xFF445264.toInt(),
            textMuted = 0xFF606D7B.toInt(),
            border = 0xFFD8DEE6.toInt(),
            accent = 0xFF1A4A8E.toInt(),
            onAccent = 0xFFFFFFFF.toInt(),
            error = 0xFFEF4444.toInt(),
            warning = 0xFFF59E0B.toInt(),
            success = 0xFF10B981.toInt(),
        )

        val DEFAULT_DARK = OverlayColors(
            bgPrimary = 0xFF191C21.toInt(),
            bgSecondary = 0xFF24282F.toInt(),
            bgTertiary = 0xFF20242A.toInt(),
            bgHover = 0xFF323943.toInt(),
            textPrimary = 0xFFF1F3F6.toInt(),
            textSecondary = 0xFFC5CBD4.toInt(),
            textMuted = 0xFFA6B1BF.toInt(),
            border = 0xFF3A414B.toInt(),
            accent = 0xFF1A4A8E.toInt(),
            onAccent = 0xFFFFFFFF.toInt(),
            error = 0xFFEF4444.toInt(),
            warning = 0xFFF59E0B.toInt(),
            success = 0xFF10B981.toInt(),
        )

        fun defaultFor(dark: Boolean): OverlayColors = if (dark) DEFAULT_DARK else DEFAULT_LIGHT
    }
}

/**
 * Pure JVM-safe color parsing & WCAG contrast calculations matching MXU `src/themes/contrast.ts`.
 */
internal object OverlayColorMath {
    private const val DARK_INK: Int = 0xFF1B2532.toInt()
    private const val PURE_BLACK: Int = 0xFF000000.toInt()
    private const val PURE_WHITE: Int = 0xFFFFFFFF.toInt()

    fun parseHexOrNull(raw: String?): Int? {
        val text = raw?.trim().orEmpty()
        if (!text.startsWith("#")) return null
        val hex = text.substring(1)
        return when (hex.length) {
            3 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return null
                val g = hex[1].digitToIntOrNull(16) ?: return null
                val b = hex[2].digitToIntOrNull(16) ?: return null
                (0xFF shl 24) or ((r * 17) shl 16) or ((g * 17) shl 8) or (b * 17)
            }
            6 -> {
                val rgb = hex.toLongOrNull(16) ?: return null
                (0xFF000000L or rgb).toInt()
            }
            8 -> {
                hex.toLongOrNull(16)?.toInt()
            }
            else -> null
        }
    }

    fun withAlpha(color: Int, alpha: Int): Int {
        val clamped = alpha.coerceIn(0, 255)
        return (clamped shl 24) or (color and 0x00FFFFFF)
    }

    fun blend(foreground: Int, background: Int, ratio: Float): Int {
        val t = ratio.coerceIn(0f, 1f)
        val inv = 1f - t
        val r = (((foreground ushr 16) and 0xFF) * t + ((background ushr 16) and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        val g = (((foreground ushr 8) and 0xFF) * t + ((background ushr 8) and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        val b = ((foreground and 0xFF) * t + (background and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        return (0xFF shl 24) or (r shl 16) or (g shl 8) or b
    }

    fun relativeLuminance(color: Int): Double {
        fun channel(v: Int): Double {
            val s = v / 255.0
            return if (s <= 0.04045) s / 12.92 else ((s + 0.055) / 1.055).pow(2.4)
        }
        val r = channel((color ushr 16) and 0xFF)
        val g = channel((color ushr 8) and 0xFF)
        val b = channel(color and 0xFF)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    fun contrastRatio(c1: Int, c2: Int): Double {
        val l1 = relativeLuminance(c1) + 0.05
        val l2 = relativeLuminance(c2) + 0.05
        return if (l1 >= l2) l1 / l2 else l2 / l1
    }

    /** Matches MXU `textOnFill`: white down to 3:1 contrast, otherwise dark ink `#1b2532` or `#000000`. */
    fun textOnFill(fill: Int): Int {
        val base = relativeLuminance(fill) + 0.05
        if (1.05 / base >= 3.0) return PURE_WHITE
        val darkLum = relativeLuminance(DARK_INK) + 0.05
        return if (base / darkLum >= 4.5) DARK_INK else PURE_BLACK
    }

    /** Matches MXU `readableTint`: keeps hue while stepping toward [foreground] until contrast >= 4.5:1. */
    fun readableTint(color: Int, background: Int, foreground: Int): Int {
        val sr = (color ushr 16) and 0xFF
        val sg = (color ushr 8) and 0xFF
        val sb = color and 0xFF
        val er = (foreground ushr 16) and 0xFF
        val eg = (foreground ushr 8) and 0xFF
        val eb = foreground and 0xFF
        for (step in 0 until 10) {
            val r = sr + ((er - sr) * step) / 10
            val g = sg + ((eg - sg) * step) / 10
            val b = sb + ((eb - sb) * step) / 10
            val candidate = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
            if (contrastRatio(candidate, background) >= 4.5) {
                return candidate
            }
        }
        return foreground
    }
}

/**
 * Complete localized string bundle for Android native floating controls & overlay dialogs,
 * synced from WebView i18n or hydrated from Android 5-locale `strings.xml` on cold start.
 */
internal data class OverlayStrings(
    val modeTitle: String = "Start automation",
    val presetsTab: String = "Saved tasks",
    val currentPageTab: String = "Current page",
    val start: String = "Start",
    val close: String = "Close",
    val openApp: String = "Open FGAA",
    val detecting: String = "Recognizing page…",
    val resetLimits: String = "Reset limits",
    val noPresets: String = "Connect on the FGAA home page and configure a task first.",
    val noMatchingConfig: String = "No matching configuration is available for this server. Add a battle configuration in FGAA first.",
    val startFailedTitle: String = "Could not start task",
    val configChanged: String = "The task or connection has changed. Select it again to use the latest settings.",
    val launchFailedDetail: String = "The task could not start. Check the connection and task status on the FGAA home page, then try again.",
    val invalidNumber: String = "Enter a whole number from %1\$d to %2\$d.",
    val decreaseField: String = "Decrease %1\$s",
    val increaseField: String = "Increase %1\$s",
    val clearSearch: String = "Clear search",
    val unsupportedMode: String = "Unsupported page",
    val serverMismatchTitle: String = "Server mismatch",
    val serverMismatchWarning: String = "This saved task targets %1\$s, but %2\$s is currently in the foreground.",
    val serverMismatchConfirm: String = "Confirm cross-server launch",
    val sqConfirmTitle: String = "Confirm Saint Quartz refill",
    val sqConfirmWarning: String = "This launch will spend Saint Quartz to refill AP. Continue?",
    val sqConfirmAction: String = "Confirm spending Saint Quartz",
    val noSavedPresets: String = "No saved tasks yet",
    val preparing: String = "Preparing…",
    val serverChangedError: String = "Foreground server changed. Reopen the overlay.",
    val foregroundLostError: String = "Game left the foreground. Return to the game and try again.",
    val capsuleResume: String = "Resume",
    val capsuleStopAfterRun: String = "Finish",
    val capsuleStop: String = "Stop",
    val capsuleOpenApp: String = "FGAA",
    val startWithRuns: String = "Start · %1\$d runs",
    val stopAfterRunPending: String = "Applying stop-after-run…",
    val noBattleConfigsHint: String = "No battle configurations for this server. Create one in FGAA or pick another utility.",
    val pause: String = "Pause",
    val resume: String = "Resume",
    val pausePending: String = "Waiting…",
    val stop: String = "Stop",
    val stopAfterRun: String = "Stop after run",
    val cancelStopAfterRun: String = "Cancel stop after run",
    val stopAfterRunArmed: String = "Stop after run",
    val runsLabel: String = "Runs",
    val refillsLabel: String = "Refills",
    val ceDropsLabel: String = "CEs",
    val remoteConnected: String = "PC remote",
    val remoteRoleObserver: String = "View only",
    val remoteRoleTuner: String = "Can adjust",
    val remoteRoleOperator: String = "Full control",
    val remoteDisconnectDesc: String = "Tap to disconnect remote session and take over locally",
    val dragControls: String = "Drag run controls",
    val searchPlaceholder: String = "Search configurations…",
    val noSearchResults: String = "No matching configurations",
    val battleConfigs: String = "Battle configs",
    val utilityModes: String = "Utilities",
    val recentTag: String = "Recent",
    val lastStopNotice: String = "Last stopped",
    val backToLauncher: String = "Back",
    val detectedPrefix: String = "Detected",
    val rescanPage: String = "Re-scan",
    val noExtraOptionsHint: String = "No extra options needed. Tap Start to run.",
    val moreConditions: String = "More conditions",
    val otherToolsEntry: String = "Other tools (FP / Gifts…)",
    val refillShortLabels: Map<String, String> = DEFAULT_REFILL_SHORT_LABELS,
    val activePhases: Map<String, String> = DEFAULT_ACTIVE_PHASES,
    val servers: Map<String, String> = DEFAULT_SERVERS,
    val modes: Map<String, String> = DEFAULT_MODES,
    val stopReasons: Map<String, String> = DEFAULT_STOP_REASONS,
) {
    fun serverDisplayName(serverKey: String): String =
        servers[serverKey]?.takeIf { it.isNotBlank() } ?: serverKey

    fun modeDisplayName(modeKey: String): String =
        modes[modeKey]?.takeIf { it.isNotBlank() } ?: modeKey

    fun refillShortLabel(resourceKey: String, fallback: String = resourceKey): String =
        refillShortLabels[resourceKey]?.takeIf { it.isNotBlank() } ?: fallback

    /** Localizes lowercase/snake_case live `activePhase` codes (and falls back to PascalCase mode names — O-P1-4). */
    fun phaseDisplayName(phaseKey: String): String {
        val raw = phaseKey.trim()
        if (raw.isEmpty()) return ""
        val lower = raw.lowercase(Locale.ROOT)
        activePhases[raw]?.takeIf { it.isNotBlank() }?.let { return it }
        activePhases[lower]?.takeIf { it.isNotBlank() }?.let { return it }
        if (lower == "next_run_committed") {
            activePhases["next_run_ready"]?.takeIf { it.isNotBlank() }?.let { return it }
        }
        modes[raw]?.takeIf { it.isNotBlank() }?.let { return it }
        modes.entries.firstOrNull { it.key.equals(raw, ignoreCase = true) }
            ?.value?.takeIf { it.isNotBlank() }?.let { return it }
        return raw
    }

    fun localizeStopReason(reasonCode: String?, detailMessage: String? = null): String {
        val raw = reasonCode?.trim().orEmpty()
        if (raw.isNotEmpty()) {
            stopReasons[raw]?.takeIf { it.isNotBlank() }?.let { return it }
            stopReasons[raw.lowercase(Locale.ROOT)]?.takeIf { it.isNotBlank() }?.let { return it }
        }
        val detail = detailMessage?.trim().orEmpty()
        if (detail.isNotEmpty()) return detail
        return raw
    }

    fun formatInvalidNumber(min: Long, max: Long): String {
        val template = invalidNumber
        if (template.contains("{{min}}") || template.contains("{{max}}")) {
            return template.replace("{{min}}", min.toString()).replace("{{max}}", max.toString())
        }
        if (template.contains("{min}") || template.contains("{max}")) {
            return template.replace("{min}", min.toString()).replace("{max}", max.toString())
        }
        if (template.contains("%1\$d") || template.contains("%d")) {
            return runCatching { String.format(Locale.US, template, min, max) }
                .getOrElse { "$template ($min–$max)" }
        }
        return "$template ($min–$max)"
    }

    fun formatDecreaseField(fieldLabel: String): String =
        formatSingleString(decreaseField, fieldLabel)

    fun formatIncreaseField(fieldLabel: String): String =
        formatSingleString(increaseField, fieldLabel)

    fun formatServerMismatchWarning(presetServer: String, foregroundServer: String): String {
        val template = serverMismatchWarning
        if (template.contains("{{presetServer}}") || template.contains("{{foregroundServer}}")) {
            return template
                .replace("{{presetServer}}", presetServer)
                .replace("{{foregroundServer}}", foregroundServer)
        }
        if (template.contains("{{preset}}") || template.contains("{{foreground}}")) {
            return template
                .replace("{{preset}}", presetServer)
                .replace("{{foreground}}", foregroundServer)
        }
        if (template.contains("%1\$s") || template.contains("%2\$s") || template.contains("%s")) {
            return runCatching { String.format(Locale.US, template, presetServer, foregroundServer) }
                .getOrElse { "$template ($presetServer / $foregroundServer)" }
        }
        return "$template ($presetServer / $foregroundServer)"
    }

    fun formatStartWithRuns(runs: Long): String {
        val template = startWithRuns
        if (template.contains("{{runs}}")) return template.replace("{{runs}}", runs.toString())
        if (template.contains("{{count}}")) return template.replace("{{count}}", runs.toString())
        if (template.contains("{runs}")) return template.replace("{runs}", runs.toString())
        if (template.contains("%1\$d") || template.contains("%d")) {
            return runCatching { String.format(Locale.US, template, runs) }
                .getOrElse { "$start · $runs" }
        }
        return "$start · $runs"
    }

    fun formatRemoteRole(role: String): String = when (role.trim().lowercase(Locale.ROOT)) {
        "observer" -> remoteRoleObserver
        "tuner" -> remoteRoleTuner
        "operator" -> remoteRoleOperator
        else -> role.trim().take(16)
    }

    fun formatRemoteConnected(role: String): String {
        val roleText = formatRemoteRole(role)
        val template = remoteConnected
        if (template.contains("{{role}}")) return template.replace("{{role}}", roleText)
        if (template.contains("{role}")) return template.replace("{role}", roleText)
        if (template.contains("%1\$s") || template.contains("%s")) {
            return runCatching { String.format(Locale.US, template, roleText) }
                .getOrElse { if (roleText.isNotEmpty()) "$template · $roleText" else template }
        }
        return if (roleText.isNotEmpty()) "$template · $roleText" else template
    }

    private fun formatSingleString(template: String, value: String): String {
        if (template.contains("{{field}}")) return template.replace("{{field}}", value)
        if (template.contains("{{label}}")) return template.replace("{{label}}", value)
        if (template.contains("{field}")) return template.replace("{field}", value)
        if (template.contains("{label}")) return template.replace("{label}", value)
        if (template.contains("%1\$s") || template.contains("%s")) {
            return runCatching { String.format(Locale.US, template, value) }
                .getOrElse { "$template $value" }
        }
        return "$template $value"
    }

    companion object {
        val DEFAULT_REFILL_SHORT_LABELS: Map<String, String> = linkedMapOf(
            "none" to "None",
            "Copper" to "Copper",
            "Bronze" to "Bronze",
            "Silver" to "Silver",
            "Gold" to "Gold",
            "SQ" to "SQ",
        )

        val DEFAULT_ACTIVE_PHASES: Map<String, String> = linkedMapOf(
            "battle" to "In battle",
            "support" to "Picking support",
            "navigation" to "Locating quest",
            "ap_regen" to "Waiting for AP",
            "attention" to "Needs attention",
            "next_run_ready" to "Next run",
        )

        val DEFAULT_SERVERS: Map<String, String> = linkedMapOf(
            "Cn" to "Chinese",
            "Tw" to "Taiwan",
            "Jp" to "Japanese",
            "Jp BFGO" to "Japanese BFGO",
            "En" to "English",
            "En BFGO" to "English BFGO",
            "Kr" to "Korean",
        )

        val DEFAULT_MODES: Map<String, String> = linkedMapOf(
            "Battle" to "Battle",
            "FP" to "FP summon",
            "Lottery" to "Lottery",
            "PresentBox" to "Present box",
            "CEBomb" to "CE bomb",
            "ServantLevel" to "Servant leveling",
            "SupportImageMaker" to "Support image maker",
            "Navigate" to "Locate quest",
            "StartGame" to "Start game",
        )

        val DEFAULT_STOP_REASONS: Map<String, String> = linkedMapOf(
            "inventory_full" to "Inventory full",
            "present_box_full" to "Present box full",
            "no_suitable_ce" to "No suitable CE found",
            "support_images_not_found" to "Support images missing",
            "support_not_found" to "Matching support not found",
            "no_servant_selected" to "No Servant selected",
            "embers_or_qp_exhausted" to "Out of embers or QP",
            "ascension_required" to "Ascension required",
            "ascension_unavailable" to "Ascension unavailable",
            "grail_required" to "Palingenesis required",
            "qp_exhausted" to "Out of QP",
            "servant_deselected" to "Servant deselected",
            "skill_upgrade_no_progress" to "Skill upgrade stalled",
            "withdraw_disabled" to "Defeated (withdraw disabled)",
            "ap_exhausted" to "Out of AP",
            "manual_support_required" to "Manual support selection needed",
            "preferred_support_missing" to "Preferred support not found",
            "script_paused" to "Paused for attention",
            "command_spells_exhausted" to "Out of Command Spells",
            "skill_command_invalid" to "Invalid skill command",
            "card_priority_invalid" to "Invalid card priority",
            "execution_error" to "Execution error",
            "agent_busy" to "Automation busy",
            "conditional_battle_paused" to "Conditional battle paused",
            "server_maintenance" to "Server under maintenance",
            "navigation_resource_missing" to "Navigation resources missing",
            "capture_lost" to "Screen capture interrupted",
            "attention" to "Requires attention",
            "error" to "Stopped due to error",
        )

        fun fromResources(context: Context): OverlayStrings {
            val serverItems = runCatching {
                context.resources.getStringArray(R.array.overlay_servers)
            }.getOrNull()
            val serverKeys = CurrentPageLauncher.SUPPORTED_SERVERS
            val serversMap = buildMap {
                putAll(DEFAULT_SERVERS)
                if (serverItems != null && serverItems.size >= serverKeys.size) {
                    for (i in serverKeys.indices) {
                        put(serverKeys[i], serverItems[i])
                    }
                }
            }
            val modesMap = mapOf(
                "Battle" to context.getString(R.string.overlay_mode_battle),
                "FP" to context.getString(R.string.overlay_mode_fp),
                "Lottery" to context.getString(R.string.overlay_mode_lottery),
                "PresentBox" to context.getString(R.string.overlay_mode_present_box),
                "CEBomb" to context.getString(R.string.overlay_mode_ce_bomb),
                "ServantLevel" to context.getString(R.string.overlay_mode_servant_level),
                "SupportImageMaker" to context.getString(R.string.overlay_mode_support_image_maker),
                "Navigate" to context.getString(R.string.overlay_mode_navigate),
                "StartGame" to context.getString(R.string.overlay_mode_start_game),
            )
            val stopReasonsMap = mapOf(
                "inventory_full" to context.getString(R.string.overlay_stop_reason_inventory_full),
                "present_box_full" to context.getString(R.string.overlay_stop_reason_present_box_full),
                "no_suitable_ce" to context.getString(R.string.overlay_stop_reason_no_suitable_ce),
                "support_images_not_found" to context.getString(R.string.overlay_stop_reason_support_images_not_found),
                "support_not_found" to context.getString(R.string.overlay_stop_reason_support_not_found),
                "no_servant_selected" to context.getString(R.string.overlay_stop_reason_no_servant_selected),
                "embers_or_qp_exhausted" to context.getString(R.string.overlay_stop_reason_embers_or_qp_exhausted),
                "ascension_required" to context.getString(R.string.overlay_stop_reason_ascension_required),
                "ascension_unavailable" to context.getString(R.string.overlay_stop_reason_ascension_unavailable),
                "grail_required" to context.getString(R.string.overlay_stop_reason_grail_required),
                "qp_exhausted" to context.getString(R.string.overlay_stop_reason_qp_exhausted),
                "servant_deselected" to context.getString(R.string.overlay_stop_reason_servant_deselected),
                "skill_upgrade_no_progress" to context.getString(R.string.overlay_stop_reason_skill_upgrade_no_progress),
                "withdraw_disabled" to context.getString(R.string.overlay_stop_reason_withdraw_disabled),
                "ap_exhausted" to context.getString(R.string.overlay_stop_reason_ap_exhausted),
                "manual_support_required" to context.getString(R.string.overlay_stop_reason_manual_support_required),
                "preferred_support_missing" to context.getString(R.string.overlay_stop_reason_preferred_support_missing),
                "script_paused" to context.getString(R.string.overlay_stop_reason_script_paused),
                "command_spells_exhausted" to context.getString(R.string.overlay_stop_reason_command_spells_exhausted),
                "skill_command_invalid" to context.getString(R.string.overlay_stop_reason_skill_command_invalid),
                "card_priority_invalid" to context.getString(R.string.overlay_stop_reason_card_priority_invalid),
                "execution_error" to context.getString(R.string.overlay_stop_reason_execution_error),
                "agent_busy" to context.getString(R.string.overlay_stop_reason_agent_busy),
                "conditional_battle_paused" to context.getString(R.string.overlay_stop_reason_conditional_battle_paused),
                "server_maintenance" to context.getString(R.string.overlay_stop_reason_server_maintenance),
                "navigation_resource_missing" to context.getString(R.string.overlay_stop_reason_navigation_resource_missing),
                "capture_lost" to context.getString(R.string.overlay_stop_reason_capture_lost),
                "attention" to context.getString(R.string.overlay_stop_reason_attention),
                "error" to context.getString(R.string.overlay_stop_reason_error),
            )
            val refillShortMap = linkedMapOf(
                "none" to context.getString(R.string.overlay_refill_short_none),
                "Copper" to context.getString(R.string.overlay_refill_short_copper),
                "Bronze" to context.getString(R.string.overlay_refill_short_bronze),
                "Silver" to context.getString(R.string.overlay_refill_short_silver),
                "Gold" to context.getString(R.string.overlay_refill_short_gold),
                "SQ" to context.getString(R.string.overlay_refill_short_sq),
            )
            val activePhasesMap = linkedMapOf(
                "battle" to context.getString(R.string.overlay_phase_battle),
                "support" to context.getString(R.string.overlay_phase_support),
                "navigation" to context.getString(R.string.overlay_phase_navigation),
                "ap_regen" to context.getString(R.string.overlay_phase_ap_regen),
                "attention" to context.getString(R.string.overlay_phase_attention),
                "next_run_ready" to context.getString(R.string.overlay_phase_next_run_ready),
            )
            return OverlayStrings(
                modeTitle = context.getString(R.string.overlay_mode),
                presetsTab = context.getString(R.string.overlay_presets_tab),
                currentPageTab = context.getString(R.string.overlay_current_page_tab),
                start = context.getString(R.string.overlay_start),
                close = context.getString(R.string.overlay_close),
                openApp = context.getString(R.string.overlay_open_app),
                detecting = context.getString(R.string.overlay_detecting),
                resetLimits = context.getString(R.string.overlay_reset_limits),
                noPresets = context.getString(R.string.overlay_no_presets),
                noMatchingConfig = context.getString(R.string.overlay_no_matching_config),
                startFailedTitle = context.getString(R.string.overlay_start_failed),
                configChanged = context.getString(R.string.overlay_configuration_changed),
                launchFailedDetail = context.getString(R.string.overlay_launch_failed_detail),
                invalidNumber = context.getString(R.string.overlay_invalid_number),
                decreaseField = context.getString(R.string.overlay_decrease),
                increaseField = context.getString(R.string.overlay_increase),
                clearSearch = context.getString(R.string.overlay_clear_search),
                unsupportedMode = context.getString(R.string.overlay_unsupported_mode),
                serverMismatchTitle = context.getString(R.string.overlay_server_mismatch_title),
                serverMismatchWarning = context.getString(R.string.overlay_server_mismatch_warning),
                serverMismatchConfirm = context.getString(R.string.overlay_server_mismatch_confirm),
                sqConfirmTitle = context.getString(R.string.overlay_sq_confirm_title),
                sqConfirmWarning = context.getString(R.string.overlay_sq_confirm_warning),
                sqConfirmAction = context.getString(R.string.overlay_sq_confirm_action),
                noSavedPresets = context.getString(R.string.overlay_no_saved_presets),
                preparing = context.getString(R.string.overlay_preparing),
                serverChangedError = context.getString(R.string.overlay_server_changed),
                foregroundLostError = context.getString(R.string.overlay_foreground_lost),
                capsuleResume = context.getString(R.string.overlay_capsule_resume),
                capsuleStopAfterRun = context.getString(R.string.overlay_capsule_stop_after_run),
                capsuleStop = context.getString(R.string.overlay_capsule_stop),
                capsuleOpenApp = context.getString(R.string.overlay_capsule_open_app),
                startWithRuns = context.getString(R.string.overlay_start_with_runs),
                stopAfterRunPending = context.getString(R.string.overlay_stop_after_run_pending),
                noBattleConfigsHint = context.getString(R.string.overlay_no_battle_configs_hint),
                pause = context.getString(R.string.task_pause),
                resume = context.getString(R.string.task_resume),
                pausePending = context.getString(R.string.task_pause_pending),
                stop = context.getString(R.string.overlay_stop),
                stopAfterRun = context.getString(R.string.overlay_stop_after_run),
                cancelStopAfterRun = context.getString(R.string.overlay_cancel_stop_after_run),
                stopAfterRunArmed = context.getString(R.string.overlay_stop_after_run_armed),
                runsLabel = context.getString(R.string.overlay_runs_label),
                refillsLabel = context.getString(R.string.overlay_refills_label),
                ceDropsLabel = context.getString(R.string.overlay_ce_drops_label),
                remoteConnected = context.getString(R.string.overlay_remote_connected),
                remoteRoleObserver = context.getString(R.string.overlay_remote_role_observer),
                remoteRoleTuner = context.getString(R.string.overlay_remote_role_tuner),
                remoteRoleOperator = context.getString(R.string.overlay_remote_role_operator),
                remoteDisconnectDesc = context.getString(R.string.overlay_remote_disconnect_desc),
                dragControls = context.getString(R.string.controls_drag),
                searchPlaceholder = context.getString(R.string.overlay_search_placeholder),
                noSearchResults = context.getString(R.string.overlay_no_search_results),
                battleConfigs = context.getString(R.string.overlay_battle_configs),
                utilityModes = context.getString(R.string.overlay_utility_modes),
                recentTag = context.getString(R.string.overlay_recent_tag),
                lastStopNotice = context.getString(R.string.overlay_last_stop_notice),
                backToLauncher = context.getString(R.string.overlay_back_to_launcher),
                detectedPrefix = context.getString(R.string.overlay_detected_prefix),
                rescanPage = context.getString(R.string.overlay_rescan_page),
                noExtraOptionsHint = context.getString(R.string.overlay_no_extra_options_hint),
                moreConditions = context.getString(R.string.overlay_more_conditions),
                otherToolsEntry = context.getString(R.string.overlay_other_tools_entry),
                refillShortLabels = refillShortMap,
                activePhases = activePhasesMap,
                servers = serversMap,
                modes = modesMap,
                stopReasons = stopReasonsMap,
            )
        }
    }
}

/** Immutable appearance snapshot consumed by all native Android overlay views. */
internal data class OverlayAppearanceSnapshot(
    val dark: Boolean,
    val language: String,
    val colors: OverlayColors,
    val strings: OverlayStrings,
    val version: Long = 0L,
)

/**
 * Manages FGAA's live theme & locale synchronization for native Android overlays,
 * persisting the last snapshot in `SharedPreferences("overlay-appearance")` for instant cold starts.
 */
internal object OverlayAppearance {
    private const val PREFS_NAME = "overlay-appearance"
    private const val PREF_PAYLOAD = "payload_json"
    const val MAX_PAYLOAD_BYTES = 32768

    private val lock = Any()
    private val versionCounter = AtomicLong(0L)
    @Volatile private var cachedPayload: String? = null
    @Volatile private var cachedSnapshot: OverlayAppearanceSnapshot? = null
    @Volatile private var loadedFromPrefs = false

    fun currentVersion(): Long = versionCounter.get()

    fun current(context: Context): OverlayAppearanceSnapshot {
        // Fast path: return cached snapshot immediately without touching Android Resources (Astra P2 #24).
        synchronized(lock) {
            val snapshot = cachedSnapshot
            if (snapshot != null && cachedPayload != null) {
                return snapshot
            }
        }
        val raw = synchronized(lock) {
            if (!loadedFromPrefs) {
                loadedFromPrefs = true
                cachedPayload = runCatching {
                    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                        .getString(PREF_PAYLOAD, null)
                }.getOrNull()
            }
            val snapshot = cachedSnapshot
            if (snapshot != null && cachedPayload != null) {
                return snapshot
            }
            cachedPayload
        }
        val systemDark = isSystemDark(context)
        val fallbackStrings = OverlayStrings.fromResources(context)
        val parsed = parseFromJson(
            payload = raw,
            systemDark = systemDark,
            fallbackStrings = fallbackStrings,
            version = versionCounter.get(),
        )
        if (raw != null) {
            synchronized(lock) {
                if (cachedPayload == raw) {
                    cachedSnapshot = parsed
                }
            }
        }
        return parsed
    }

    fun updateFromJson(context: Context, payload: String): OverlayAppearanceSnapshot {
        require(payload.toByteArray(Charsets.UTF_8).size <= MAX_PAYLOAD_BYTES) {
            "Overlay appearance payload exceeds $MAX_PAYLOAD_BYTES bytes"
        }
        val systemDark = isSystemDark(context)
        val fallbackStrings = OverlayStrings.fromResources(context)
        val trimmed = payload.trim()
        // Validate JSON object shape before persisting so malformed writes never corrupt cold-start state.
        val root = Json.parseToJsonElement(trimmed) as? JsonObject
            ?: throw IllegalArgumentException("Overlay appearance payload must be a JSON object")
        val nextVersion = versionCounter.incrementAndGet()
        val parsed = parseObject(root, systemDark, fallbackStrings, nextVersion)
        synchronized(lock) {
            loadedFromPrefs = true
            cachedPayload = trimmed
            cachedSnapshot = parsed
        }
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(PREF_PAYLOAD, trimmed)
                .apply()
        }
        return parsed
    }

    /** Pure JVM-testable parser: falls back cleanly per field on missing/malformed JSON. */
    fun parseFromJson(
        payload: String?,
        systemDark: Boolean,
        fallbackStrings: OverlayStrings = OverlayStrings(),
        version: Long = 0L,
    ): OverlayAppearanceSnapshot {
        val trimmed = payload?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return defaultSnapshot(systemDark, fallbackStrings, version)
        }
        val root = runCatching { Json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
            ?: return defaultSnapshot(systemDark, fallbackStrings, version)
        return parseObject(root, systemDark, fallbackStrings, version)
    }

    fun defaultSnapshot(
        systemDark: Boolean,
        fallbackStrings: OverlayStrings = OverlayStrings(),
        version: Long = 0L,
    ): OverlayAppearanceSnapshot = OverlayAppearanceSnapshot(
        dark = systemDark,
        language = defaultLanguageTag(),
        colors = OverlayColors.defaultFor(systemDark),
        strings = fallbackStrings,
        version = version,
    )

    private fun parseObject(
        root: JsonObject,
        systemDark: Boolean,
        fallbackStrings: OverlayStrings,
        version: Long,
    ): OverlayAppearanceSnapshot {
        val dark = root.bool("dark") ?: systemDark
        val language = root.str("language") ?: defaultLanguageTag()
        val baseColors = OverlayColors.defaultFor(dark)
        val colorsObj = root.obj("colors")
        val parsedAccent = colorsObj?.color("accent") ?: baseColors.accent
        val parsedOnAccent = colorsObj?.color("onAccent")
            ?: if (colorsObj?.str("accent") != null) {
                OverlayColorMath.textOnFill(parsedAccent)
            } else {
                baseColors.onAccent
            }
        val colors = OverlayColors(
            bgPrimary = colorsObj?.color("bgPrimary") ?: baseColors.bgPrimary,
            bgSecondary = colorsObj?.color("bgSecondary") ?: baseColors.bgSecondary,
            bgTertiary = colorsObj?.color("bgTertiary") ?: baseColors.bgTertiary,
            bgHover = colorsObj?.color("bgHover") ?: baseColors.bgHover,
            textPrimary = colorsObj?.color("textPrimary") ?: baseColors.textPrimary,
            textSecondary = colorsObj?.color("textSecondary") ?: baseColors.textSecondary,
            textMuted = colorsObj?.color("textMuted") ?: baseColors.textMuted,
            border = colorsObj?.color("border") ?: baseColors.border,
            accent = parsedAccent,
            onAccent = parsedOnAccent,
            error = colorsObj?.color("error") ?: baseColors.error,
            warning = colorsObj?.color("warning") ?: baseColors.warning,
            success = colorsObj?.color("success") ?: baseColors.success,
        )

        val s = root.obj("strings")
        val mergedRefillShortLabels = mergeStringMap(fallbackStrings.refillShortLabels, s?.obj("refillShortLabels"))
        val mergedActivePhases = mergeStringMap(fallbackStrings.activePhases, s?.obj("activePhases"))
        val mergedServers = mergeStringMap(fallbackStrings.servers, s?.obj("servers"))
        val mergedModes = mergeStringMap(fallbackStrings.modes, s?.obj("modes"))
        val mergedStopReasons = mergeStringMap(fallbackStrings.stopReasons, s?.obj("stopReasons"))

        val strings = OverlayStrings(
            modeTitle = s?.str("modeTitle") ?: fallbackStrings.modeTitle,
            presetsTab = s?.str("presetsTab") ?: fallbackStrings.presetsTab,
            currentPageTab = s?.str("currentPageTab") ?: fallbackStrings.currentPageTab,
            start = s?.str("start") ?: fallbackStrings.start,
            close = s?.str("close") ?: fallbackStrings.close,
            openApp = s?.str("openApp") ?: fallbackStrings.openApp,
            detecting = s?.str("detecting") ?: fallbackStrings.detecting,
            resetLimits = s?.str("resetLimits") ?: fallbackStrings.resetLimits,
            noPresets = s?.str("noPresets") ?: fallbackStrings.noPresets,
            noMatchingConfig = s?.str("noMatchingConfig") ?: fallbackStrings.noMatchingConfig,
            startFailedTitle = s?.str("startFailedTitle") ?: fallbackStrings.startFailedTitle,
            configChanged = s?.str("configChanged") ?: fallbackStrings.configChanged,
            launchFailedDetail = s?.str("launchFailedDetail") ?: fallbackStrings.launchFailedDetail,
            invalidNumber = s?.str("invalidNumber") ?: fallbackStrings.invalidNumber,
            decreaseField = s?.str("decreaseField") ?: fallbackStrings.decreaseField,
            increaseField = s?.str("increaseField") ?: fallbackStrings.increaseField,
            clearSearch = s?.str("clearSearch") ?: fallbackStrings.clearSearch,
            unsupportedMode = s?.str("unsupportedMode") ?: fallbackStrings.unsupportedMode,
            serverMismatchTitle = s?.str("serverMismatchTitle") ?: fallbackStrings.serverMismatchTitle,
            serverMismatchWarning = s?.str("serverMismatchWarning") ?: fallbackStrings.serverMismatchWarning,
            serverMismatchConfirm = s?.str("serverMismatchConfirm") ?: fallbackStrings.serverMismatchConfirm,
            sqConfirmTitle = s?.str("sqConfirmTitle") ?: fallbackStrings.sqConfirmTitle,
            sqConfirmWarning = s?.str("sqConfirmWarning") ?: fallbackStrings.sqConfirmWarning,
            sqConfirmAction = s?.str("sqConfirmAction") ?: fallbackStrings.sqConfirmAction,
            noSavedPresets = s?.str("noSavedPresets") ?: fallbackStrings.noSavedPresets,
            preparing = s?.str("preparing") ?: fallbackStrings.preparing,
            serverChangedError = s?.str("serverChangedError") ?: fallbackStrings.serverChangedError,
            foregroundLostError = s?.str("foregroundLostError") ?: fallbackStrings.foregroundLostError,
            capsuleResume = s?.str("capsuleResume") ?: fallbackStrings.capsuleResume,
            capsuleStopAfterRun = s?.str("capsuleStopAfterRun") ?: fallbackStrings.capsuleStopAfterRun,
            capsuleStop = s?.str("capsuleStop") ?: fallbackStrings.capsuleStop,
            capsuleOpenApp = s?.str("capsuleOpenApp") ?: fallbackStrings.capsuleOpenApp,
            startWithRuns = s?.str("startWithRuns") ?: fallbackStrings.startWithRuns,
            stopAfterRunPending = s?.str("stopAfterRunPending") ?: fallbackStrings.stopAfterRunPending,
            noBattleConfigsHint = s?.str("noBattleConfigsHint") ?: fallbackStrings.noBattleConfigsHint,
            pause = s?.str("pause") ?: fallbackStrings.pause,
            resume = s?.str("resume") ?: fallbackStrings.resume,
            pausePending = s?.str("pausePending") ?: fallbackStrings.pausePending,
            stop = s?.str("stop") ?: fallbackStrings.stop,
            stopAfterRun = s?.str("stopAfterRun") ?: fallbackStrings.stopAfterRun,
            cancelStopAfterRun = s?.str("cancelStopAfterRun") ?: fallbackStrings.cancelStopAfterRun,
            stopAfterRunArmed = s?.str("stopAfterRunArmed") ?: fallbackStrings.stopAfterRunArmed,
            runsLabel = s?.str("runsLabel") ?: fallbackStrings.runsLabel,
            refillsLabel = s?.str("refillsLabel") ?: fallbackStrings.refillsLabel,
            ceDropsLabel = s?.str("ceDropsLabel") ?: fallbackStrings.ceDropsLabel,
            remoteConnected = s?.str("remoteConnected") ?: fallbackStrings.remoteConnected,
            remoteRoleObserver = s?.str("remoteRoleObserver") ?: fallbackStrings.remoteRoleObserver,
            remoteRoleTuner = s?.str("remoteRoleTuner") ?: fallbackStrings.remoteRoleTuner,
            remoteRoleOperator = s?.str("remoteRoleOperator") ?: fallbackStrings.remoteRoleOperator,
            remoteDisconnectDesc = s?.str("remoteDisconnectDesc") ?: fallbackStrings.remoteDisconnectDesc,
            dragControls = s?.str("dragControls") ?: fallbackStrings.dragControls,
            searchPlaceholder = s?.str("searchPlaceholder") ?: fallbackStrings.searchPlaceholder,
            noSearchResults = s?.str("noSearchResults") ?: fallbackStrings.noSearchResults,
            battleConfigs = s?.str("battleConfigs") ?: fallbackStrings.battleConfigs,
            utilityModes = s?.str("utilityModes") ?: fallbackStrings.utilityModes,
            recentTag = s?.str("recentTag") ?: fallbackStrings.recentTag,
            lastStopNotice = s?.str("lastStopNotice") ?: fallbackStrings.lastStopNotice,
            backToLauncher = s?.str("backToLauncher") ?: fallbackStrings.backToLauncher,
            detectedPrefix = s?.str("detectedPrefix") ?: fallbackStrings.detectedPrefix,
            rescanPage = s?.str("rescanPage") ?: fallbackStrings.rescanPage,
            noExtraOptionsHint = s?.str("noExtraOptionsHint") ?: fallbackStrings.noExtraOptionsHint,
            moreConditions = s?.str("moreConditions") ?: fallbackStrings.moreConditions,
            otherToolsEntry = s?.str("otherToolsEntry") ?: fallbackStrings.otherToolsEntry,
            refillShortLabels = mergedRefillShortLabels,
            activePhases = mergedActivePhases,
            servers = mergedServers,
            modes = mergedModes,
            stopReasons = mergedStopReasons,
        )

        return OverlayAppearanceSnapshot(
            dark = dark,
            language = language,
            colors = colors,
            strings = strings,
            version = version,
        )
    }

    private fun mergeStringMap(base: Map<String, String>, overlay: JsonObject?): Map<String, String> =
        buildMap {
            putAll(base)
            overlay?.forEach { (k, v) ->
                (v as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
                    ?.takeIf { it.isNotEmpty() }
                    ?.let { put(k, it) }
            }
        }

    internal fun resetForTest() {
        synchronized(lock) {
            cachedPayload = null
            cachedSnapshot = null
            loadedFromPrefs = false
        }
    }

    internal fun installCachedSnapshotForTest(payload: String, snapshot: OverlayAppearanceSnapshot) {
        synchronized(lock) {
            loadedFromPrefs = true
            cachedPayload = payload
            cachedSnapshot = snapshot
        }
    }

    private fun isSystemDark(context: Context): Boolean = runCatching {
        (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    }.getOrDefault(false)

    private fun defaultLanguageTag(): String {
        val locale = Locale.getDefault()
        val lang = locale.language.lowercase(Locale.ROOT)
        val country = locale.country.uppercase(Locale.ROOT)
        return when {
            lang == "zh" && country in setOf("TW", "HK", "MO") -> "zh-TW"
            lang == "zh" -> "zh-CN"
            lang == "ja" -> "ja-JP"
            lang == "ko" -> "ko-KR"
            else -> "en-US"
        }
    }

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

    private fun JsonObject.obj(key: String): JsonObject? =
        this[key] as? JsonObject

    private fun JsonObject.color(key: String): Int? =
        OverlayColorMath.parseHexOrNull(str(key))
}
