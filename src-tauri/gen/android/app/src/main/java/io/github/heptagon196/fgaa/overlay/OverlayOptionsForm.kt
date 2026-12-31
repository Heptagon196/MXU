package io.github.heptagon196.fgaa.overlay

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.CurrentPageLauncher
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.OverlayOptionFieldSpec
import io.github.heptagon196.fgaa.OverlayOptionsStore
import io.github.heptagon196.fgaa.R
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp
import io.github.heptagon196.fgaa.overlay.widgets.OverlayErrorBanner
import io.github.heptagon196.fgaa.overlay.widgets.OverlayFlowLayout
import io.github.heptagon196.fgaa.overlay.widgets.OverlayStepper
import io.github.heptagon196.fgaa.overlay.widgets.OverlayStepperHandle
import io.github.heptagon196.fgaa.overlay.widgets.OverlayToggle
import io.github.heptagon196.fgaa.overlay.widgets.OverlayToggleHandle
import java.util.Locale
import kotlinx.serialization.json.JsonArray as KxJsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject as KxJsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import org.json.JSONArray
import org.json.JSONObject

/** Pure JVM-testable helper detecting legacy/bare gold-ember labels so Android strings.xml plain labels apply (H-P1-5). */
internal object OverlayEmberFieldLabelPolicy {
    const val KEY_SET_SIZE = "max_gold_ember_set_size"
    const val KEY_TOTAL_COUNT = "max_gold_ember_total_count"

    private val LEGACY_SET_SIZE_LABELS = setOf(
        KEY_SET_SIZE,
        "每组金种火数量上限",
        "每組金種火數量上限",
        "Maximum gold ember stack",
        "金種火 1 枠あたりの最大数",
        "금종화 묶음당 최대 수량",
    )

    private val LEGACY_TOTAL_COUNT_LABELS = setOf(
        KEY_TOTAL_COUNT,
        "金种火总数上限",
        "金種火總數上限",
        "Maximum total gold embers",
        "金種火の合計上限数",
        "금종화 총 수량 상한",
    )

    fun shouldUseLocalizedFallback(fieldKey: String, rawLabel: String): Boolean {
        val trimmed = rawLabel.trim()
        return when (fieldKey) {
            KEY_SET_SIZE -> trimmed.isEmpty() || trimmed in LEGACY_SET_SIZE_LABELS
            KEY_TOTAL_COUNT -> trimmed.isEmpty() || trimmed in LEGACY_TOTAL_COUNT_LABELS
            else -> false
        }
    }
}

/** Optional localized labels attached to `ServantLevel` ascension fields for 3-way pill rendering (O-P1-1). */
internal data class ServantAscensionUiLabels(
    val groupLabel: String,
    val noneLabel: String,
    val redirectLabel: String,
    val performLabel: String,
    val duplicateHint: String? = null,
)

/** Optional localized labels attached to `CEBomb` rarity fields for 1~2★ dual-pill rendering (O-P2-1). */
internal data class CeBombRarityUiLabels(
    val star1Label: String,
    val star2Label: String,
)

/** Pure JVM-testable visibility policy hiding Lottery gold-ember limits when receiving embers is off (O-P2-1). */
internal object OverlayLotteryEmberVisibilityPolicy {
    const val KEY_RECEIVE_EMBERS = "receive_embers_when_gift_box_full"
    val EMBER_LIMIT_KEYS: Set<String> = setOf(
        OverlayEmberFieldLabelPolicy.KEY_SET_SIZE,
        OverlayEmberFieldLabelPolicy.KEY_TOTAL_COUNT,
    )

    fun isEmberLimitField(fieldKey: String): Boolean = fieldKey in EMBER_LIMIT_KEYS

    fun shouldShowEmberLimitField(mode: String, receiveEmbersWhenGiftBoxFull: Boolean): Boolean =
        mode != "Lottery" || receiveEmbersWhenGiftBoxFull
}

/** Pure JVM-testable 1~2★ dual-pill policy for `CEBomb` `ce_bomb_target_rarity` preserving integer wire values (O-P2-1). */
internal object OverlayCeBombRarityPolicy {
    const val KEY_TARGET_RARITY = "ce_bomb_target_rarity"
    const val RARITY_1_STAR = 1L
    const val RARITY_2_STAR = 2L
    val SUPPORTED_RARITIES: List<Long> = listOf(RARITY_1_STAR, RARITY_2_STAR)

    fun isCeBombRarityField(mode: String, field: ParsedOverlayField.NumberField): Boolean =
        mode == "CEBomb" &&
            field.key == KEY_TARGET_RARITY &&
            field.min == RARITY_1_STAR &&
            field.max == RARITY_2_STAR

    fun normalizeRarity(value: Long): Long =
        if (value == RARITY_2_STAR) RARITY_2_STAR else RARITY_1_STAR

    fun applyRarityToDraft(
        workbenchState: OverlayWorkbenchState,
        server: String,
        mode: String,
        rarity: Long,
        presetId: String? = null,
    ) {
        workbenchState.updateDraftField(
            server = server,
            mode = mode,
            fieldKey = KEY_TARGET_RARITY,
            value = normalizeRarity(rarity),
            presetId = presetId,
        )
    }
}

/** Coupled `(refill_resource, refill_count)` transition result (O-P0-3). */
internal data class RefillDraftUpdate(
    val refillResource: String,
    val refillCount: Long,
)

/** Pure JVM-testable coupling policy between `refill_resource` and `refill_count` (O-P0-3). */
internal object OverlayRefillPolicy {
    fun normalizeInitial(
        resource: String,
        count: Long,
        allowedChoices: List<String>,
        minCount: Long,
        maxCount: Long,
    ): RefillDraftUpdate {
        val hasNone = "none" in allowedChoices
        val validResource = when {
            resource in allowedChoices -> resource
            hasNone -> "none"
            else -> allowedChoices.firstOrNull() ?: "none"
        }
        val clampedCount = count.coerceIn(minCount, maxCount)
        if (validResource != "none" && clampedCount <= 0L && hasNone) {
            return RefillDraftUpdate("none", 0L.coerceIn(minCount, maxCount))
        }
        if (validResource == "none" && clampedCount != 0L && 0L in minCount..maxCount) {
            return RefillDraftUpdate("none", 0L)
        }
        return RefillDraftUpdate(validResource, clampedCount)
    }

    fun onResourceSelected(
        currentResource: String,
        clickedResource: String,
        currentCount: Long,
        hasNoneChoice: Boolean,
        minCount: Long,
        maxCount: Long,
    ): RefillDraftUpdate {
        val nextResource = if (clickedResource == currentResource && hasNoneChoice && clickedResource != "none") {
            "none"
        } else {
            clickedResource
        }
        if (nextResource == "none") {
            return RefillDraftUpdate("none", 0L.coerceIn(minCount, maxCount))
        }
        val nextCount = if (currentCount <= 0L) {
            1L.coerceIn(minCount, maxCount)
        } else {
            currentCount.coerceIn(minCount, maxCount)
        }
        return RefillDraftUpdate(nextResource, nextCount)
    }

    fun onCountChanged(
        currentResource: String,
        nextCount: Long,
        hasNoneChoice: Boolean,
        minCount: Long,
        maxCount: Long,
    ): RefillDraftUpdate {
        val clamped = nextCount.coerceIn(minCount, maxCount)
        if (currentResource != "none" && clamped <= 0L && hasNoneChoice) {
            return RefillDraftUpdate("none", 0L.coerceIn(minCount, maxCount))
        }
        return RefillDraftUpdate(currentResource, clamped)
    }
}

/** Coupled `(should_limit_runs, limit_runs)` update emitted by quick presets or stepper actions (O-P0-1). */
internal data class RunLimitDraftUpdate(
    val shouldLimitRuns: Boolean,
    val limitRuns: Long,
)

/** Pure JVM-testable visibility policy hiding `refill_count` when `refill_resource == "none"` (O-P0-1). */
internal object OverlayBattleRefillVisibilityPolicy {
    fun shouldShowRefillCount(refillResource: String): Boolean {
        val trimmed = refillResource.trim()
        return trimmed.isNotEmpty() && trimmed != "none"
    }
}

/** Pure JVM-testable quick-preset & auto-enable policy for Battle `limit_runs` (O-P0-1). */
internal object OverlayRunLimitPolicy {
    val QUICK_PRESETS: List<Long> = listOf(1L, 3L, 5L, 10L)

    fun onPresetSelected(presetValue: Long, min: Long, max: Long): RunLimitDraftUpdate =
        RunLimitDraftUpdate(
            shouldLimitRuns = true,
            limitRuns = presetValue.coerceIn(min, max),
        )

    fun onIncrementClicked(
        currentlyEnabled: Boolean,
        currentValue: Long,
        min: Long,
        max: Long,
    ): RunLimitDraftUpdate {
        val clampedCurrent = currentValue.coerceIn(min, max)
        val next = (clampedCurrent + 1L).coerceIn(min, max)
        return RunLimitDraftUpdate(shouldLimitRuns = true, limitRuns = next)
    }

    fun onDecrementClicked(
        currentlyEnabled: Boolean,
        currentValue: Long,
        min: Long,
        max: Long,
    ): RunLimitDraftUpdate {
        val clampedCurrent = currentValue.coerceIn(min, max)
        if (!currentlyEnabled) {
            return RunLimitDraftUpdate(shouldLimitRuns = false, limitRuns = clampedCurrent)
        }
        return RunLimitDraftUpdate(
            shouldLimitRuns = true,
            limitRuns = (clampedCurrent - 1L).coerceIn(min, max),
        )
    }

    fun onDirectInput(parsedValue: Long, min: Long, max: Long): RunLimitDraftUpdate =
        RunLimitDraftUpdate(
            shouldLimitRuns = true,
            limitRuns = parsedValue.coerceIn(min, max),
        )
}

/** Pure JVM-testable collapsible "More conditions" policy with active-condition auto-expand (O-P0-1). */
internal object OverlayBattleMoreConditionsPolicy {
    val MORE_CONDITION_TOGGLE_KEYS: List<String> = listOf(
        "wait_for_ap_regeneration",
        "should_limit_mats",
        "should_limit_ces",
    )

    fun activeConditionCount(
        draft: Map<String, Any>,
        presentFieldKeys: Set<String>,
    ): Int = MORE_CONDITION_TOGGLE_KEYS.count { key ->
        key in presentFieldKeys && draft[key] == true
    }

    fun shouldAutoExpand(
        draft: Map<String, Any>,
        presentFieldKeys: Set<String>,
    ): Boolean = activeConditionCount(draft, presentFieldKeys) > 0

    fun resolveInitialExpanded(
        userOverrideExpanded: Boolean?,
        draft: Map<String, Any>,
        presentFieldKeys: Set<String>,
    ): Boolean = when {
        shouldAutoExpand(draft, presentFieldKeys) -> true
        userOverrideExpanded != null -> userOverrideExpanded
        else -> false
    }
}

/** 3-way UI mode for ServantLevel max-level ascension mapped onto the 2 protocol booleans (O-P1-1). */
internal enum class ServantAscensionMode(val id: String) {
    NONE("none"),
    REDIRECT("redirect"),
    PERFORM("perform"),
}

/** Pure JVM-testable mapping between ServantLevel 3-way ascension selector and engine booleans (O-P1-1). */
internal object OverlayServantAscensionPolicy {
    const val KEY_REDIRECT = "level_redirect_servant_ascension"
    const val KEY_PERFORM = "level_perform_servant_ascension"

    fun modeFromBooleans(redirect: Boolean, perform: Boolean): ServantAscensionMode = when {
        !redirect -> ServantAscensionMode.NONE
        perform -> ServantAscensionMode.PERFORM
        else -> ServantAscensionMode.REDIRECT
    }

    fun booleansForMode(mode: ServantAscensionMode): Pair<Boolean, Boolean> = when (mode) {
        ServantAscensionMode.NONE -> false to false
        ServantAscensionMode.REDIRECT -> true to false
        ServantAscensionMode.PERFORM -> true to true
    }

    fun applyModeToDraft(
        workbenchState: OverlayWorkbenchState,
        server: String,
        mode: String,
        ascensionMode: ServantAscensionMode,
        presetId: String? = null,
    ) {
        val (redirect, perform) = booleansForMode(ascensionMode)
        workbenchState.updateDraftField(server, mode, KEY_REDIRECT, redirect, presetId)
        workbenchState.updateDraftField(server, mode, KEY_PERFORM, perform, presetId)
    }
}

/** Safe parsed representation of a single overlay template field (guards missing labels — Arch #32). */
internal sealed class ParsedOverlayField {
    abstract val key: String
    abstract val label: String

    data class BoolField(
        override val key: String,
        override val label: String,
        val defaultValue: Boolean,
        val ascensionUi: ServantAscensionUiLabels? = null,
    ) : ParsedOverlayField()

    data class NumberField(
        override val key: String,
        override val label: String,
        val defaultValue: Long,
        val min: Long,
        val max: Long,
        val ceBombRarityUi: CeBombRarityUiLabels? = null,
    ) : ParsedOverlayField()

    data class ChoiceField(
        override val key: String,
        override val label: String,
        val defaultValue: String,
        val choices: List<Pair<String, String>>,
    ) : ParsedOverlayField()

    fun toOptionSpec(): OverlayOptionFieldSpec = when (this) {
        is BoolField -> OverlayOptionFieldSpec.BoolField(key, defaultValue)
        is NumberField -> OverlayOptionFieldSpec.NumberField(key, defaultValue, min, max)
        is ChoiceField -> OverlayOptionFieldSpec.ChoiceField(key, defaultValue, choices.map { it.first })
    }
}

/**
 * Pure JVM-testable defensive parser for launcher template `fields` arrays (Astra Arch #32).
 * Never throws `JSONException` when `label` or optional fields are omitted or blank:
 * falls back cleanly to the field `key` / choice `value` and skips structurally corrupt entries.
 */
internal object OverlayTemplateFieldParser {
    fun parseFields(fieldsArray: JSONArray?): List<ParsedOverlayField> {
        if (fieldsArray == null || fieldsArray.length() == 0) return emptyList()
        return buildList(fieldsArray.length()) {
            for (i in 0 until fieldsArray.length()) {
                val obj = fieldsArray.optJSONObject(i) ?: continue
                parseSingleField(obj)?.let(::add)
            }
        }
    }

    fun parseSingleField(obj: JSONObject): ParsedOverlayField? {
        val key = obj.optString("key", "").trim()
        if (key.isEmpty()) return null
        val kind = obj.optString("kind", "").trim()
        // Guard missing or blank label gracefully at render time (Astra Arch #32).
        val label = if (obj.isNull("label")) {
            key
        } else {
            obj.optString("label", "").trim().ifEmpty { key }
        }
        return when (kind) {
            "boolean" -> ParsedOverlayField.BoolField(
                key = key,
                label = label,
                defaultValue = obj.optBoolean("value", false),
                ascensionUi = parseAscensionUi(obj.optJSONObject("ascensionUi")),
            )
            "number" -> {
                val rawMin = if (obj.has("min") && !obj.isNull("min")) obj.optLong("min", 0L) else 0L
                val rawMax = if (obj.has("max") && !obj.isNull("max")) obj.optLong("max", 999L) else 999L
                val min = minOf(rawMin, rawMax)
                val max = maxOf(rawMin, rawMax)
                val rawVal = if (obj.has("value") && !obj.isNull("value")) obj.optLong("value", min) else min
                ParsedOverlayField.NumberField(
                    key = key,
                    label = label,
                    defaultValue = rawVal.coerceIn(min, max),
                    min = min,
                    max = max,
                    ceBombRarityUi = parseCeBombRarityUi(obj.optJSONObject("ceBombRarityUi")),
                )
            }
            "choice" -> {
                val choicesArr = obj.optJSONArray("choices") ?: return null
                val choices = buildList(choicesArr.length()) {
                    for (idx in 0 until choicesArr.length()) {
                        val cObj = choicesArr.optJSONObject(idx) ?: continue
                        val cVal = cObj.optString("value", "").trim()
                        if (cVal.isEmpty()) continue
                        val cLabel = if (cObj.isNull("label")) {
                            cVal
                        } else {
                            cObj.optString("label", "").trim().ifEmpty { cVal }
                        }
                        add(cVal to cLabel)
                    }
                }
                if (choices.isEmpty()) return null
                val rawDefault = obj.optString("value", "").trim()
                val effectiveDefault = if (choices.any { it.first == rawDefault }) rawDefault else choices.first().first
                ParsedOverlayField.ChoiceField(
                    key = key,
                    label = label,
                    defaultValue = effectiveDefault,
                    choices = choices,
                )
            }
            else -> null
        }
    }

    /** Pure JVM-testable overload using `kotlinx.serialization.json` (used by `OverlayContractFixtureTest`). */
    fun parseFields(fieldsArray: KxJsonArray?): List<ParsedOverlayField> {
        if (fieldsArray == null || fieldsArray.isEmpty()) return emptyList()
        return buildList(fieldsArray.size) {
            for (elem in fieldsArray) {
                val obj = elem as? KxJsonObject ?: continue
                parseSingleField(obj)?.let(::add)
            }
        }
    }

    fun parseSingleField(obj: KxJsonObject): ParsedOverlayField? {
        fun str(k: String): String =
            (obj[k] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
        fun boolOr(k: String, default: Boolean): Boolean =
            (obj[k] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: default
        fun longOr(k: String, default: Long): Long =
            (obj[k] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: default

        val key = str("key")
        if (key.isEmpty()) return null
        val kind = str("kind")
        val label = if (obj["label"] == null || obj["label"] is JsonNull) {
            key
        } else {
            str("label").ifEmpty { key }
        }
        return when (kind) {
            "boolean" -> ParsedOverlayField.BoolField(
                key = key,
                label = label,
                defaultValue = boolOr("value", false),
                ascensionUi = parseAscensionUi(obj["ascensionUi"] as? KxJsonObject),
            )
            "number" -> {
                val rawMin = longOr("min", 0L)
                val rawMax = longOr("max", 999L)
                val min = minOf(rawMin, rawMax)
                val max = maxOf(rawMin, rawMax)
                val rawVal = longOr("value", min)
                ParsedOverlayField.NumberField(
                    key = key,
                    label = label,
                    defaultValue = rawVal.coerceIn(min, max),
                    min = min,
                    max = max,
                    ceBombRarityUi = parseCeBombRarityUi(obj["ceBombRarityUi"] as? KxJsonObject),
                )
            }
            "choice" -> {
                val choicesArr = obj["choices"] as? KxJsonArray ?: return null
                val choices = buildList(choicesArr.size) {
                    for (cElem in choicesArr) {
                        val cObj = cElem as? KxJsonObject ?: continue
                        val cVal = (cObj["value"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
                        if (cVal.isEmpty()) continue
                        val cLabel = (cObj["label"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
                            .ifEmpty { cVal }
                        add(cVal to cLabel)
                    }
                }
                if (choices.isEmpty()) return null
                val rawDefault = str("value")
                val effectiveDefault = if (choices.any { it.first == rawDefault }) rawDefault else choices.first().first
                ParsedOverlayField.ChoiceField(
                    key = key,
                    label = label,
                    defaultValue = effectiveDefault,
                    choices = choices,
                )
            }
            else -> null
        }
    }

    private fun parseAscensionUi(uiObj: JSONObject?): ServantAscensionUiLabels? {
        if (uiObj == null) return null
        fun str(k: String): String =
            if (uiObj.isNull(k)) "" else uiObj.optString(k, "").trim()
        val groupLabel = str("label")
        val noneLabel = str("noneLabel")
        val redirectLabel = str("redirectLabel")
        val performLabel = str("performLabel")
        if (groupLabel.isEmpty() || noneLabel.isEmpty() || redirectLabel.isEmpty() || performLabel.isEmpty()) {
            return null
        }
        val duplicateHint = str("duplicateHint").takeIf { it.isNotEmpty() }
        return ServantAscensionUiLabels(
            groupLabel = groupLabel,
            noneLabel = noneLabel,
            redirectLabel = redirectLabel,
            performLabel = performLabel,
            duplicateHint = duplicateHint,
        )
    }

    private fun parseAscensionUi(uiObj: KxJsonObject?): ServantAscensionUiLabels? {
        if (uiObj == null) return null
        fun str(k: String): String =
            (uiObj[k] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
        val groupLabel = str("label")
        val noneLabel = str("noneLabel")
        val redirectLabel = str("redirectLabel")
        val performLabel = str("performLabel")
        if (groupLabel.isEmpty() || noneLabel.isEmpty() || redirectLabel.isEmpty() || performLabel.isEmpty()) {
            return null
        }
        val duplicateHint = str("duplicateHint").takeIf { it.isNotEmpty() }
        return ServantAscensionUiLabels(
            groupLabel = groupLabel,
            noneLabel = noneLabel,
            redirectLabel = redirectLabel,
            performLabel = performLabel,
            duplicateHint = duplicateHint,
        )
    }

    private fun parseCeBombRarityUi(uiObj: JSONObject?): CeBombRarityUiLabels? {
        if (uiObj == null) return null
        fun str(k: String): String =
            if (uiObj.isNull(k)) "" else uiObj.optString(k, "").trim()
        val star1Label = str("star1Label")
        val star2Label = str("star2Label")
        if (star1Label.isEmpty() || star2Label.isEmpty()) return null
        return CeBombRarityUiLabels(star1Label = star1Label, star2Label = star2Label)
    }

    private fun parseCeBombRarityUi(uiObj: KxJsonObject?): CeBombRarityUiLabels? {
        if (uiObj == null) return null
        fun str(k: String): String =
            (uiObj[k] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()
        val star1Label = str("star1Label")
        val star2Label = str("star2Label")
        if (star1Label.isEmpty() || star2Label.isEmpty()) return null
        return CeBombRarityUiLabels(star1Label = star1Label, star2Label = star2Label)
    }
}

/** Controller for an inline Battle/Utility options form rendered inside the Workbench right pane. */
internal interface InlineOptionsController {
    val isBattleMode: Boolean
    fun hasResettableLimits(): Boolean
    fun resetLimits()
    fun setFrozen(isFrozen: Boolean)
    fun validateAndCollect(): Pair<String, Map<String, Any>>?
    fun findFocusView(tag: Any): View?
}

/**
 * Builds the compact Battle / Utility options form inside the workbench right pane,
 * strictly bound to [OverlayWorkbenchState] session drafts so edits survive config/tab switches,
 * rescans, rotations, and theme rebinds (Astra P1 #10, P2 #18, #21, #22, Arch #32).
 */
internal object OverlayOptionsForm {
    private val BATTLE_LIMIT_KINDS = listOf("runs", "mats", "ces")

    private fun resolveLocalizedContext(context: Context, languageTag: String): Context {
        val tag = languageTag.trim()
        if (tag.isEmpty()) return context
        val locale = when (tag.lowercase(Locale.ROOT)) {
            "zh-cn", "zh-hans", "zh-hans-cn" -> Locale.SIMPLIFIED_CHINESE
            "zh-tw", "zh-hk", "zh-hant", "zh-hant-tw" -> Locale.TRADITIONAL_CHINESE
            "ja", "ja-jp" -> Locale.JAPAN
            "ko", "ko-kr" -> Locale.KOREA
            "en", "en-us" -> Locale.US
            else -> Locale.forLanguageTag(tag)
        }
        return runCatching {
            val config = Configuration(context.resources.configuration)
            config.setLocale(locale)
            context.createConfigurationContext(config)
        }.getOrDefault(context)
    }

    private fun resolveServantAscensionLabels(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        redirectField: ParsedOverlayField.BoolField,
    ): ServantAscensionUiLabels {
        redirectField.ascensionUi?.let { return it }
        val localizedCtx = resolveLocalizedContext(context, appearance.language)
        fun resStr(resId: Int, fallback: String): String =
            runCatching { localizedCtx.getString(resId) }
                .getOrElse { runCatching { context.getString(resId) }.getOrDefault(fallback) }
        return ServantAscensionUiLabels(
            groupLabel = resStr(R.string.overlay_servant_ascension_label, "Max-level Ascension"),
            noneLabel = resStr(R.string.overlay_servant_ascension_none, "Do nothing"),
            redirectLabel = resStr(R.string.overlay_servant_ascension_redirect, "Go to screen"),
            performLabel = resStr(R.string.overlay_servant_ascension_perform, "Auto ascend"),
            duplicateHint = resStr(
                R.string.overlay_servant_ascension_duplicate_hint,
                "Ascension of duplicate Servants is not supported.",
            ),
        )
    }

    private fun resolveCeBombRarityLabels(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        field: ParsedOverlayField.NumberField,
    ): CeBombRarityUiLabels {
        field.ceBombRarityUi?.let { return it }
        val localizedCtx = resolveLocalizedContext(context, appearance.language)
        fun resStr(resId: Int, fallback: String): String =
            runCatching { localizedCtx.getString(resId) }
                .getOrElse { runCatching { context.getString(resId) }.getOrDefault(fallback) }
        return CeBombRarityUiLabels(
            star1Label = resStr(R.string.overlay_ce_bomb_rarity_1, "1★ CE"),
            star2Label = resStr(R.string.overlay_ce_bomb_rarity_2, "2★ CE"),
        )
    }

    private fun resolveEmberFieldLabel(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        field: ParsedOverlayField.NumberField,
    ): String {
        if (!OverlayEmberFieldLabelPolicy.shouldUseLocalizedFallback(field.key, field.label)) {
            return field.label
        }
        val resId = when (field.key) {
            OverlayEmberFieldLabelPolicy.KEY_SET_SIZE -> R.string.overlay_max_gold_ember_set_size
            OverlayEmberFieldLabelPolicy.KEY_TOTAL_COUNT -> R.string.overlay_max_gold_ember_total_count
            else -> return field.label
        }
        val localizedCtx = resolveLocalizedContext(context, appearance.language)
        return runCatching { localizedCtx.getString(resId) }
            .getOrElse { runCatching { context.getString(resId) }.getOrDefault(field.label) }
    }

    fun populate(
        context: Context,
        container: LinearLayout,
        appearance: OverlayAppearanceSnapshot,
        server: String,
        template: JSONObject,
        workbenchState: OverlayWorkbenchState,
        compactDensity: Boolean,
        initiallyFrozen: Boolean,
        onResetStateChanged: (hasCustomLimits: Boolean) -> Unit,
        onDraftMutated: () -> Unit,
    ): InlineOptionsController {
        val c = appearance.colors
        val s = appearance.strings
        val mode = template.optString("mode", "")
        val presetId = CurrentPageLauncher.extractBattlePresetId(template)
        val parsedFields = OverlayTemplateFieldParser.parseFields(template.optJSONArray("fields"))
        val fieldSpecs = parsedFields.map { it.toOptionSpec() }
        val optionsStore = OverlayOptionsStore.shared(context)
        val hydrated = optionsStore.hydrateForTemplate(server, mode, fieldSpecs, presetId = presetId)
        val draft = workbenchState.draftFor(server, mode, hydrated, presetId = presetId)
        val fieldByKey = parsedFields.associateBy { it.key }

        val steppers = mutableMapOf<String, OverlayStepperHandle>()
        val toggles = mutableMapOf<String, OverlayToggleHandle>()
        val choiceRefreshers = mutableListOf<(Boolean) -> Unit>()
        val freezeListeners = mutableListOf<(Boolean) -> Unit>()
        var refillChoiceRefresher: ((Boolean) -> Unit)? = null
        var runLimitRefresher: (() -> Unit)? = null
        var runLimitResetter: (() -> Unit)? = null
        var moreConditionsHeaderRefresher: (() -> Unit)? = null
        var syncingRefillCoupling = false
        val validators = mutableListOf<() -> Boolean>()
        var sqBannerSlot: LinearLayout? = null
        var sqConfirmToggle: OverlayToggleHandle? = null
        var frozen = initiallyFrozen
        val presentLimitKinds = BATTLE_LIMIT_KINDS.filter { kind ->
            "should_limit_$kind" in fieldByKey && "limit_$kind" in fieldByKey
        }

        fun currentBool(key: String, fallback: Boolean = false): Boolean =
            (draft[key] as? Boolean) ?: fallback

        fun currentLong(key: String, fallback: Long = 0L): Long =
            (draft[key] as? Number)?.toLong() ?: fallback

        fun currentStr(key: String, fallback: String = ""): String =
            (draft[key] as? String) ?: fallback

        fun isDependentEnabled(key: String): Boolean = when (key) {
            "refill_count" -> OverlayBattleRefillVisibilityPolicy.shouldShowRefillCount(
                currentStr("refill_resource", "none"),
            )
            "limit_runs", "limit_mats", "limit_ces" -> currentBool("should_$key", false)
            "fp_limit" -> currentBool("should_fp_limit", false)
            OverlayEmberFieldLabelPolicy.KEY_SET_SIZE,
            OverlayEmberFieldLabelPolicy.KEY_TOTAL_COUNT,
            -> OverlayLotteryEmberVisibilityPolicy.shouldShowEmberLimitField(
                mode = mode,
                receiveEmbersWhenGiftBoxFull = currentBool(
                    OverlayLotteryEmberVisibilityPolicy.KEY_RECEIVE_EMBERS,
                    false,
                ),
            )
            else -> true
        }

        fun hasCustomBattleLimits(): Boolean =
            mode == "Battle" && presentLimitKinds.any { kind ->
                currentBool("should_limit_$kind", false) || currentLong("limit_$kind", 1L) != 1L
            }

        fun renderSqWarningBanner() {
            val slot = sqBannerSlot ?: return
            slot.removeAllViews()
            sqConfirmToggle = null
            if (workbenchState.isSqSelected(server, mode, presetId)) {
                slot.visibility = View.VISIBLE
                val (banner, toggleHandle) = OverlayErrorBanner.confirmationWarningBanner(
                    context = context,
                    appearance = appearance,
                    title = s.sqConfirmTitle,
                    warningText = s.sqConfirmWarning,
                    confirmLabel = s.sqConfirmAction,
                    initialConfirmed = workbenchState.sqConfirmed,
                    enabled = !frozen,
                ) { confirmed ->
                    if (!frozen) {
                        workbenchState.sqConfirmed = confirmed
                        onDraftMutated()
                    }
                }
                sqConfirmToggle = toggleHandle
                slot.addView(banner)
            } else {
                slot.visibility = View.GONE
            }
        }

        fun syncDependencies() {
            steppers.forEach { (key, handle) ->
                val enabled = isDependentEnabled(key)
                if (mode == "Battle" && key == "refill_count") {
                    handle.setEnabledState(enabled)
                    handle.root.visibility = if (enabled) View.VISIBLE else View.GONE
                } else if (mode == "Lottery" && OverlayLotteryEmberVisibilityPolicy.isEmberLimitField(key)) {
                    handle.setEnabledState(enabled)
                    handle.root.visibility = if (enabled) View.VISIBLE else View.GONE
                } else if (mode == "Battle" && key == "limit_runs") {
                    // Managed by interactive run-limit control so `+` & presets stay tappable while off.
                    runLimitRefresher?.invoke()
                } else {
                    handle.setEnabledState(enabled)
                }
            }
            moreConditionsHeaderRefresher?.invoke()
            renderSqWarningBanner()
            onResetStateChanged(hasCustomBattleLimits())
            onDraftMutated()
        }

        fun addFieldControl(parent: LinearLayout, field: ParsedOverlayField) {
            val key = field.key
            when (field) {
                is ParsedOverlayField.BoolField -> {
                    val toggle = OverlayToggle.compactToggleRow(
                        context = context,
                        appearance = appearance,
                        label = field.label,
                        initialChecked = currentBool(key, field.defaultValue),
                        compactDensity = compactDensity,
                    ) { checked ->
                        if (frozen) return@compactToggleRow
                        workbenchState.updateDraftField(server, mode, key, checked, presetId)
                        syncDependencies()
                    }
                    toggle.setFrozen(frozen)
                    toggles[key] = toggle
                    parent.addView(toggle.root)
                }
                is ParsedOverlayField.NumberField -> {
                    if (OverlayCeBombRarityPolicy.isCeBombRarityField(mode, field)) {
                        val labels = resolveCeBombRarityLabels(context, appearance, field)
                        val rawCurrent = (draft[key] as? Number)?.toLong()
                        val initialRarity = OverlayCeBombRarityPolicy.normalizeRarity(
                            rawCurrent ?: field.defaultValue,
                        )
                        if (rawCurrent != initialRarity) {
                            OverlayCeBombRarityPolicy.applyRarityToDraft(
                                workbenchState = workbenchState,
                                server = server,
                                mode = mode,
                                rarity = initialRarity,
                                presetId = presetId,
                            )
                        }
                        parent.addView(
                            TextView(context).apply {
                                text = field.label
                                setTextColor(c.textSecondary)
                                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                                setTypeface(typeface, Typeface.BOLD)
                                setPadding(0, 0, 0, dp(context, if (compactDensity) 4 else 6))
                            },
                        )
                        val chipsFlow = OverlayFlowLayout(context, dp(context, 8), dp(context, 6)).apply {
                            setPadding(0, 0, 0, dp(context, 4))
                        }
                        val rarityChoices = listOf(
                            OverlayCeBombRarityPolicy.RARITY_1_STAR to labels.star1Label,
                            OverlayCeBombRarityPolicy.RARITY_2_STAR to labels.star2Label,
                        )
                        lateinit var renderRarityChips: (Boolean) -> Unit
                        renderRarityChips = { isFrozen ->
                            chipsFlow.removeAllViews()
                            val selectedRarity = OverlayCeBombRarityPolicy.normalizeRarity(
                                currentLong(key, field.defaultValue),
                            )
                            for ((rarityValue, rarityLabel) in rarityChoices) {
                                val active = rarityValue == selectedRarity
                                val chip = OverlayButtons.pillChip(
                                    context = context,
                                    appearance = appearance,
                                    label = rarityLabel,
                                    selected = active,
                                    compact = false,
                                ) {
                                    if (frozen) return@pillChip
                                    OverlayCeBombRarityPolicy.applyRarityToDraft(
                                        workbenchState = workbenchState,
                                        server = server,
                                        mode = mode,
                                        rarity = rarityValue,
                                        presetId = presetId,
                                    )
                                    renderRarityChips(frozen)
                                    syncDependencies()
                                }
                                chip.minimumHeight = dp(context, 40)
                                chip.setPadding(dp(context, 14), dp(context, 8), dp(context, 14), dp(context, 8))
                                chip.contentDescription = rarityLabel
                                OverlayButtons.setButtonEnabled(chip, !isFrozen)
                                chipsFlow.addView(chip)
                            }
                        }
                        renderRarityChips(frozen)
                        choiceRefreshers.add(renderRarityChips)
                        parent.addView(chipsFlow)
                        return
                    }
                    val initial = currentLong(key, field.defaultValue).coerceIn(field.min, field.max)
                    val displayLabel = resolveEmberFieldLabel(context, appearance, field)
                    val stepper = OverlayStepper.compactStepperRow(
                        context = context,
                        appearance = appearance,
                        fieldKey = key,
                        label = displayLabel,
                        initialValue = initial,
                        min = field.min,
                        max = field.max,
                        compactDensity = compactDensity,
                    ) { nextValue ->
                        if (frozen) return@compactStepperRow
                        if (mode == "Battle" && key == "refill_count") {
                            if (syncingRefillCoupling) {
                                workbenchState.updateDraftField(server, mode, key, nextValue, presetId)
                                return@compactStepperRow
                            }
                            val resField = fieldByKey["refill_resource"] as? ParsedOverlayField.ChoiceField
                            val hasNoneChoice = resField?.choices?.any { it.first == "none" } == true
                            val curRes = currentStr("refill_resource", resField?.defaultValue ?: "none")
                            val coupled = OverlayRefillPolicy.onCountChanged(
                                currentResource = curRes,
                                nextCount = nextValue,
                                hasNoneChoice = hasNoneChoice,
                                minCount = field.min,
                                maxCount = field.max,
                            )
                            workbenchState.updateDraftField(server, mode, "refill_count", coupled.refillCount, presetId)
                            if (coupled.refillResource != curRes) {
                                workbenchState.updateDraftField(
                                    server,
                                    mode,
                                    "refill_resource",
                                    coupled.refillResource,
                                    presetId,
                                )
                                refillChoiceRefresher?.invoke(frozen)
                                syncDependencies()
                            } else {
                                onResetStateChanged(hasCustomBattleLimits())
                                onDraftMutated()
                            }
                            return@compactStepperRow
                        }
                        workbenchState.updateDraftField(server, mode, key, nextValue, presetId)
                        onResetStateChanged(hasCustomBattleLimits())
                        onDraftMutated()
                    }
                    stepper.setFrozen(frozen)
                    steppers[key] = stepper
                    validators.add(stepper.validate)
                    parent.addView(stepper.root)
                }
                is ParsedOverlayField.ChoiceField -> {
                    parent.addView(
                        TextView(context).apply {
                            text = field.label
                            setTextColor(c.textSecondary)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                            setTypeface(typeface, Typeface.BOLD)
                            setPadding(0, 0, 0, dp(context, if (compactDensity) 4 else 6))
                        },
                    )
                    val isBattleRefillChoice = mode == "Battle" && key == "refill_resource"
                    val chipsGap = dp(context, if (isBattleRefillChoice) 5 else 6)
                    val chipsFlow = OverlayFlowLayout(context, chipsGap, chipsGap).apply {
                        setPadding(0, 0, 0, dp(context, if (isBattleRefillChoice) 2 else 4))
                    }
                    val hasNoneChoice = field.choices.any { it.first == "none" }
                    val initialChoice = currentStr(key, field.defaultValue)
                    if (field.choices.none { it.first == initialChoice }) {
                        val fallbackChoice = if (hasNoneChoice) "none" else field.defaultValue
                        workbenchState.updateDraftField(server, mode, key, fallbackChoice, presetId)
                    }

                    lateinit var renderChoiceChips: (Boolean) -> Unit
                    renderChoiceChips = { isFrozen ->
                        chipsFlow.removeAllViews()
                        val selectedChoice = currentStr(key, field.defaultValue)
                        for ((choiceValue, choiceLabel) in field.choices) {
                            val active = choiceValue == selectedChoice
                            val displayLabel = if (isBattleRefillChoice) {
                                s.refillShortLabel(choiceValue, fallback = choiceLabel)
                            } else {
                                choiceLabel
                            }
                            val chip = OverlayButtons.pillChip(
                                context = context,
                                appearance = appearance,
                                label = displayLabel,
                                selected = active,
                                compact = true,
                            ) {
                                if (frozen) return@pillChip
                                if (isBattleRefillChoice) {
                                    val cntField = fieldByKey["refill_count"] as? ParsedOverlayField.NumberField
                                    val minCnt = cntField?.min ?: 0L
                                    val maxCnt = cntField?.max ?: 999L
                                    val coupled = OverlayRefillPolicy.onResourceSelected(
                                        currentResource = selectedChoice,
                                        clickedResource = choiceValue,
                                        currentCount = currentLong("refill_count", cntField?.defaultValue ?: 0L),
                                        hasNoneChoice = hasNoneChoice,
                                        minCount = minCnt,
                                        maxCount = maxCnt,
                                    )
                                    syncingRefillCoupling = true
                                    try {
                                        workbenchState.updateDraftField(
                                            server,
                                            mode,
                                            "refill_resource",
                                            coupled.refillResource,
                                            presetId,
                                        )
                                        workbenchState.updateDraftField(
                                            server,
                                            mode,
                                            "refill_count",
                                            coupled.refillCount,
                                            presetId,
                                        )
                                        steppers["refill_count"]?.setNumericValue(coupled.refillCount)
                                    } finally {
                                        syncingRefillCoupling = false
                                    }
                                    renderChoiceChips(frozen)
                                    syncDependencies()
                                } else {
                                    val nextChoice = if (active && hasNoneChoice && choiceValue != "none") {
                                        "none"
                                    } else {
                                        choiceValue
                                    }
                                    workbenchState.updateDraftField(server, mode, key, nextChoice, presetId)
                                    renderChoiceChips(frozen)
                                    syncDependencies()
                                }
                            }
                            if (isBattleRefillChoice) {
                                // Keep >= 40dp touch target while trimming horizontal padding so 5 chips stay single-row (O-P0-1).
                                chip.minimumHeight = dp(context, 40)
                                chip.setPadding(dp(context, 9), dp(context, 7), dp(context, 9), dp(context, 7))
                                chip.contentDescription = choiceLabel
                            }
                            OverlayButtons.setButtonEnabled(chip, !isFrozen)
                            chipsFlow.addView(chip)
                        }
                    }
                    renderChoiceChips(frozen)
                    choiceRefreshers.add(renderChoiceChips)
                    if (isBattleRefillChoice) {
                        refillChoiceRefresher = renderChoiceChips
                    }
                    parent.addView(chipsFlow)
                }
            }
        }

        if (parsedFields.isEmpty()) {
            val card = OverlayButtons.sectionCard(context, appearance, compactDensity).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                val padV = dp(context, if (compactDensity) 14 else 22)
                setPadding(dp(context, 16), padV, dp(context, 16), padV)
                addView(
                    TextView(context).apply {
                        text = s.noExtraOptionsHint
                        setTextColor(c.textSecondary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                        gravity = Gravity.CENTER
                    },
                )
            }
            container.addView(card)
        } else if (mode == "Battle") {
            val handledKeys = mutableSetOf<String>()

            // Normalize any inconsistent persisted/draft `(refill_resource, refill_count)` pair upfront (O-P0-3).
            val refillResField = fieldByKey["refill_resource"] as? ParsedOverlayField.ChoiceField
            val refillCntField = fieldByKey["refill_count"] as? ParsedOverlayField.NumberField
            if (refillResField != null && refillCntField != null) {
                val curRes = currentStr("refill_resource", refillResField.defaultValue)
                val curCnt = currentLong("refill_count", refillCntField.defaultValue)
                val normalized = OverlayRefillPolicy.normalizeInitial(
                    resource = curRes,
                    count = curCnt,
                    allowedChoices = refillResField.choices.map { it.first },
                    minCount = refillCntField.min,
                    maxCount = refillCntField.max,
                )
                if (normalized.refillResource != curRes) {
                    workbenchState.updateDraftField(server, mode, "refill_resource", normalized.refillResource, presetId)
                }
                if (normalized.refillCount != curCnt) {
                    workbenchState.updateDraftField(server, mode, "refill_count", normalized.refillCount, presetId)
                }
            }

            // Card 1: AP Refill (compact single-row short chips + SQ warning + dynamic refill_count hidden on "none" — O-P0-1)
            val apKeys = listOf("refill_resource", "refill_count")
                .filter { it in fieldByKey }
            if (apKeys.isNotEmpty()) {
                val apCard = OverlayButtons.sectionCard(context, appearance, compactDensity)
                for (key in apKeys) {
                    handledKeys += key
                    addFieldControl(apCard, fieldByKey.getValue(key))
                    if (key == "refill_resource") {
                        val slot = LinearLayout(context).apply {
                            orientation = LinearLayout.VERTICAL
                            visibility = View.GONE
                        }
                        sqBannerSlot = slot
                        apCard.addView(slot)
                    }
                }
                container.addView(apCard)
            }

            // Card 2 (Above-the-fold golden area): Run Limit + quick presets (1 / 3 / 5 / 10) where preset or `+` auto-enables (O-P0-1)
            val runBoolField = fieldByKey["should_limit_runs"] as? ParsedOverlayField.BoolField
            val runNumField = fieldByKey["limit_runs"] as? ParsedOverlayField.NumberField
            if (runBoolField != null && runNumField != null) {
                handledKeys += "should_limit_runs"
                handledKeys += "limit_runs"
                val runCard = OverlayButtons.sectionCard(context, appearance, compactDensity).apply {
                    (layoutParams as LinearLayout.LayoutParams).topMargin = dp(context, if (compactDensity) 6 else 8)
                }

                val minRuns = runNumField.min
                val maxRuns = runNumField.max
                var runProgrammatic = false
                val runErrorView = TextView(context).apply {
                    setTextColor(c.error)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                    setPadding(dp(context, 2), dp(context, 2), 0, 0)
                    visibility = View.GONE
                }
                val (runSwitchTrack, renderRunSwitch) = OverlayToggle.buildCompactSwitch(
                    context = context,
                    appearance = appearance,
                    initialChecked = currentBool("should_limit_runs", runBoolField.defaultValue),
                ) { nextChecked ->
                    if (frozen) return@buildCompactSwitch
                    workbenchState.updateDraftField(server, mode, "should_limit_runs", nextChecked, presetId)
                    syncDependencies()
                }
                runSwitchTrack.isClickable = false

                val runToggleArea = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    minimumHeight = dp(context, 40)
                    isClickable = true
                    isFocusable = true
                    contentDescription = runBoolField.label
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginEnd = dp(context, 8)
                    }
                    addView(
                        runSwitchTrack,
                        LinearLayout.LayoutParams(dp(context, 38), dp(context, 22)).apply {
                            marginEnd = dp(context, 8)
                        },
                    )
                    addView(
                        TextView(context).apply {
                            text = runBoolField.label
                            setTextColor(c.textPrimary)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                            maxLines = 1
                            ellipsize = TextUtils.TruncateAt.END
                            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                        },
                    )
                }

                val runStepperGroup = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    background = OverlayButtons.roundedBg(context, c.bgSecondary, 10f, c.border, 1f)
                    setPadding(dp(context, 2), dp(context, 2), dp(context, 2), dp(context, 2))
                }
                val runInput = EditText(context).apply {
                    inputType = InputType.TYPE_CLASS_NUMBER
                    imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
                    setSingleLine()
                    setText(currentLong("limit_runs", runNumField.defaultValue).coerceIn(minRuns, maxRuns).toString())
                    setTextColor(c.textPrimary)
                    setHintTextColor(c.textMuted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    typeface = Typeface.MONOSPACE
                    gravity = Gravity.CENTER
                    background = null
                    setPadding(dp(context, 2), dp(context, 4), dp(context, 2), dp(context, 4))
                    contentDescription = runBoolField.label
                    tag = "stepper:limit_runs"
                    layoutParams = LinearLayout.LayoutParams(dp(context, 44), dp(context, 40))
                    setOnFocusChangeListener { v, hasFocus ->
                        if (hasFocus) OverlayWindowController.scrollFocusedViewIntoView(v)
                    }
                    setOnClickListener { v ->
                        OverlayWindowController.scrollFocusedViewIntoView(v)
                    }
                    setOnEditorActionListener { v, actionId, _ ->
                        if (actionId == EditorInfo.IME_ACTION_DONE) {
                            runCatching {
                                val imm = context.getSystemService(InputMethodManager::class.java)
                                imm?.hideSoftInputFromWindow(v.windowToken, 0)
                            }
                            v.clearFocus()
                            true
                        } else {
                            false
                        }
                    }
                }
                val runMinusBtn = TextView(context).apply {
                    text = "−"
                    setTextColor(c.textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                    setTypeface(typeface, Typeface.BOLD)
                    gravity = Gravity.CENTER
                    layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
                    background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
                    isClickable = true
                    isFocusable = true
                    contentDescription = s.formatDecreaseField(runBoolField.label)
                }
                val runPlusBtn = TextView(context).apply {
                    text = "+"
                    setTextColor(c.textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                    setTypeface(typeface, Typeface.BOLD)
                    gravity = Gravity.CENTER
                    layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
                    background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
                    isClickable = true
                    isFocusable = true
                    contentDescription = s.formatIncreaseField(runBoolField.label)
                }
                runStepperGroup.addView(runMinusBtn)
                runStepperGroup.addView(runInput)
                runStepperGroup.addView(runPlusBtn)

                val runPresetsFlow = OverlayFlowLayout(context, dp(context, 6), dp(context, 4)).apply {
                    setPadding(0, dp(context, if (compactDensity) 4 else 6), 0, 0)
                }

                lateinit var refreshRunLimitUi: () -> Unit
                fun applyRunLimitUpdate(update: RunLimitDraftUpdate) {
                    workbenchState.updateDraftField(server, mode, "should_limit_runs", update.shouldLimitRuns, presetId)
                    workbenchState.updateDraftField(server, mode, "limit_runs", update.limitRuns, presetId)
                    runProgrammatic = true
                    renderRunSwitch(update.shouldLimitRuns)
                    val nextText = update.limitRuns.toString()
                    if (runInput.text.toString() != nextText) {
                        runInput.setText(nextText)
                        runInput.setSelection(runInput.text.length)
                    }
                    runProgrammatic = false
                    runErrorView.visibility = View.GONE
                    syncDependencies()
                }

                refreshRunLimitUi = {
                    val enabled = currentBool("should_limit_runs", runBoolField.defaultValue)
                    val curVal = currentLong("limit_runs", runNumField.defaultValue).coerceIn(minRuns, maxRuns)
                    renderRunSwitch(enabled)
                    runToggleArea.isEnabled = !frozen
                    runToggleArea.alpha = if (frozen) 0.55f else 1f

                    runMinusBtn.isEnabled = !frozen && enabled
                    runMinusBtn.alpha = if (!frozen && enabled) 1f else 0.38f
                    runPlusBtn.isEnabled = !frozen
                    runPlusBtn.alpha = if (!frozen) 1f else 0.42f
                    runInput.isEnabled = !frozen
                    runInput.alpha = when {
                        frozen -> 0.42f
                        enabled -> 1f
                        else -> 0.65f
                    }
                    if (!enabled) runErrorView.visibility = View.GONE

                    runPresetsFlow.removeAllViews()
                    for (preset in OverlayRunLimitPolicy.QUICK_PRESETS) {
                        if (preset !in minRuns..maxRuns) continue
                        val active = enabled && curVal == preset
                        val chip = OverlayButtons.pillChip(
                            context = context,
                            appearance = appearance,
                            label = preset.toString(),
                            selected = active,
                            compact = true,
                        ) {
                            if (frozen) return@pillChip
                            applyRunLimitUpdate(
                                OverlayRunLimitPolicy.onPresetSelected(preset, minRuns, maxRuns),
                            )
                        }
                        chip.minimumWidth = dp(context, 44)
                        chip.minimumHeight = dp(context, 40)
                        chip.gravity = Gravity.CENTER
                        chip.contentDescription = "${runBoolField.label}: $preset"
                        OverlayButtons.setButtonEnabled(chip, !frozen)
                        runPresetsFlow.addView(chip)
                    }
                }

                runToggleArea.setOnClickListener {
                    if (frozen) return@setOnClickListener
                    val nextChecked = !currentBool("should_limit_runs", runBoolField.defaultValue)
                    workbenchState.updateDraftField(server, mode, "should_limit_runs", nextChecked, presetId)
                    syncDependencies()
                }
                runMinusBtn.setOnClickListener {
                    if (frozen) return@setOnClickListener
                    val enabled = currentBool("should_limit_runs", runBoolField.defaultValue)
                    val cur = runInput.text.toString().toLongOrNull()
                        ?: currentLong("limit_runs", runNumField.defaultValue)
                    applyRunLimitUpdate(
                        OverlayRunLimitPolicy.onDecrementClicked(enabled, cur, minRuns, maxRuns),
                    )
                }
                runPlusBtn.setOnClickListener {
                    if (frozen) return@setOnClickListener
                    val enabled = currentBool("should_limit_runs", runBoolField.defaultValue)
                    val cur = runInput.text.toString().toLongOrNull()
                        ?: currentLong("limit_runs", runNumField.defaultValue)
                    applyRunLimitUpdate(
                        OverlayRunLimitPolicy.onIncrementClicked(enabled, cur, minRuns, maxRuns),
                    )
                }
                runInput.addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                    override fun afterTextChanged(editable: Editable?) {
                        if (runProgrammatic || frozen) return
                        val parsed = editable?.toString()?.toLongOrNull()
                        if (parsed != null && parsed in minRuns..maxRuns) {
                            val update = OverlayRunLimitPolicy.onDirectInput(parsed, minRuns, maxRuns)
                            workbenchState.updateDraftField(server, mode, "should_limit_runs", update.shouldLimitRuns, presetId)
                            workbenchState.updateDraftField(server, mode, "limit_runs", update.limitRuns, presetId)
                            runErrorView.visibility = View.GONE
                            syncDependencies()
                        }
                    }
                })

                val runLimitValidate: () -> Boolean = {
                    val enabled = currentBool("should_limit_runs", runBoolField.defaultValue)
                    if (!enabled) {
                        runErrorView.visibility = View.GONE
                        true
                    } else {
                        val parsed = runInput.text.toString().toLongOrNull()
                        if (parsed != null && parsed in minRuns..maxRuns) {
                            runErrorView.visibility = View.GONE
                            workbenchState.updateDraftField(server, mode, "limit_runs", parsed, presetId)
                            true
                        } else {
                            runErrorView.text = s.formatInvalidNumber(minRuns, maxRuns)
                            runErrorView.visibility = View.VISIBLE
                            OverlayWindowController.scrollFocusedViewIntoView(runErrorView)
                            false
                        }
                    }
                }
                validators.add(runLimitValidate)

                val runRow = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    minimumHeight = dp(context, if (compactDensity) 40 else 44)
                    addView(runToggleArea)
                    addView(runStepperGroup)
                }
                runCard.addView(runRow)
                runCard.addView(runErrorView)
                runCard.addView(runPresetsFlow)
                container.addView(runCard)

                val runStepperHandle = OverlayStepperHandle(
                    root = runCard,
                    inputView = runInput,
                    fieldKey = "limit_runs",
                    validate = runLimitValidate,
                    setEnabledState = { refreshRunLimitUi() },
                    setFrozen = { refreshRunLimitUi() },
                    setNumericValue = { nextVal ->
                        val clamped = nextVal.coerceIn(minRuns, maxRuns)
                        runProgrammatic = true
                        runInput.setText(clamped.toString())
                        runProgrammatic = false
                        workbenchState.updateDraftField(server, mode, "limit_runs", clamped, presetId)
                        refreshRunLimitUi()
                    },
                    currentValue = { runInput.text.toString().toLongOrNull() },
                )
                steppers["limit_runs"] = runStepperHandle
                runLimitRefresher = refreshRunLimitUi
                runLimitResetter = {
                    runProgrammatic = true
                    renderRunSwitch(false)
                    runInput.setText("1")
                    runProgrammatic = false
                    runErrorView.visibility = View.GONE
                    refreshRunLimitUi()
                }
                refreshRunLimitUi()
            }

            // Card 3: Collapsible "More conditions" (wait_for_ap_regeneration, mats if tracked, CEs, future extras — O-P0-1)
            val secondaryLimitKinds = listOf("mats", "ces").filter { kind ->
                "should_limit_$kind" in fieldByKey && "limit_$kind" in fieldByKey
            }
            val hasWaitForAp = "wait_for_ap_regeneration" in fieldByKey
            val moreConditionKeys = buildSet {
                if (hasWaitForAp) add("wait_for_ap_regeneration")
                for (kind in secondaryLimitKinds) {
                    add("should_limit_$kind")
                    add("limit_$kind")
                }
            }
            val extras = parsedFields.filter { it.key !in handledKeys && it.key !in moreConditionKeys }

            if (hasWaitForAp || secondaryLimitKinds.isNotEmpty() || extras.isNotEmpty()) {
                val presentMoreKeys = fieldByKey.keys
                var moreExpanded = OverlayBattleMoreConditionsPolicy.resolveInitialExpanded(
                    userOverrideExpanded = workbenchState.moreConditionsExpandedOverride(server, presetId),
                    draft = draft,
                    presentFieldKeys = presentMoreKeys,
                )

                val moreCard = OverlayButtons.sectionCard(context, appearance, compactDensity).apply {
                    (layoutParams as LinearLayout.LayoutParams).topMargin = dp(context, if (compactDensity) 6 else 8)
                }
                val moreTitleView = TextView(context).apply {
                    text = s.moreConditions
                    setTextColor(c.textSecondary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    setTypeface(typeface, Typeface.BOLD)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }
                val moreBadgeSlot = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                }
                val moreChevron = ImageView(context).apply {
                    setImageResource(R.drawable.fgaa_chevron)
                    imageTintList = ColorStateList.valueOf(c.textSecondary)
                    layoutParams = LinearLayout.LayoutParams(dp(context, 16), dp(context, 16))
                    rotation = if (moreExpanded) 0f else -90f
                }
                val moreHeaderLeft = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginEnd = dp(context, 8)
                    }
                    addView(moreTitleView)
                    addView(moreBadgeSlot)
                }
                val moreHeaderRow = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    minimumHeight = dp(context, 40)
                    isClickable = true
                    isFocusable = true
                    contentDescription = s.moreConditions
                    background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
                    setPadding(dp(context, 2), 0, dp(context, 2), 0)
                    addView(moreHeaderLeft)
                    addView(moreChevron)
                }
                val moreBody = LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    visibility = if (moreExpanded) View.VISIBLE else View.GONE
                }
                moreBody.addView(
                    OverlayButtons.dividerView(context, c.border).apply {
                        (layoutParams as LinearLayout.LayoutParams).apply {
                            topMargin = dp(context, 4)
                            bottomMargin = dp(context, 4)
                        }
                    },
                )

                if (hasWaitForAp) {
                    handledKeys += "wait_for_ap_regeneration"
                    addFieldControl(moreBody, fieldByKey.getValue("wait_for_ap_regeneration"))
                }
                for (kind in secondaryLimitKinds) {
                    val boolKey = "should_limit_$kind"
                    val numKey = "limit_$kind"
                    handledKeys += boolKey
                    handledKeys += numKey
                    val boolField = fieldByKey[boolKey] as? ParsedOverlayField.BoolField ?: continue
                    val numField = fieldByKey[numKey] as? ParsedOverlayField.NumberField ?: continue
                    val checkedInit = currentBool(boolKey, boolField.defaultValue)
                    val numInit = currentLong(numKey, numField.defaultValue).coerceIn(numField.min, numField.max)
                    val (toggleHandle, stepperHandle) = OverlayToggle.compactToggleStepperRow(
                        context = context,
                        appearance = appearance,
                        numFieldKey = numKey,
                        label = boolField.label,
                        initialChecked = checkedInit,
                        initialValue = numInit,
                        min = numField.min,
                        max = numField.max,
                        compactDensity = compactDensity,
                        onCheckedChanged = { checked ->
                            if (frozen) return@compactToggleStepperRow
                            workbenchState.updateDraftField(server, mode, boolKey, checked, presetId)
                            syncDependencies()
                        },
                        onValueChanged = { nextVal ->
                            if (frozen) return@compactToggleStepperRow
                            workbenchState.updateDraftField(server, mode, numKey, nextVal, presetId)
                            onResetStateChanged(hasCustomBattleLimits())
                            onDraftMutated()
                        },
                    )
                    toggleHandle.setFrozen(frozen)
                    stepperHandle.setFrozen(frozen)
                    toggles[boolKey] = toggleHandle
                    steppers[numKey] = stepperHandle
                    validators.add(stepperHandle.validate)
                    moreBody.addView(toggleHandle.root)
                }
                for (extra in extras) {
                    handledKeys += extra.key
                    addFieldControl(moreBody, extra)
                }

                fun renderMoreHeader() {
                    val activeCount = OverlayBattleMoreConditionsPolicy.activeConditionCount(draft, presentMoreKeys)
                    moreTitleView.setTextColor(if (activeCount > 0) c.accentText else c.textSecondary)
                    moreChevron.rotation = if (moreExpanded) 0f else -90f
                    moreBody.visibility = if (moreExpanded) View.VISIBLE else View.GONE
                    moreBadgeSlot.removeAllViews()
                    if (activeCount > 0) {
                        moreBadgeSlot.addView(
                            OverlayButtons.badgePill(
                                context = context,
                                appearance = appearance,
                                text = activeCount.toString(),
                                accented = true,
                            ).apply {
                                layoutParams = LinearLayout.LayoutParams(
                                    LinearLayout.LayoutParams.WRAP_CONTENT,
                                    LinearLayout.LayoutParams.WRAP_CONTENT,
                                ).apply { marginStart = dp(context, 6) }
                            },
                        )
                    }
                    moreHeaderRow.isEnabled = !frozen
                    moreHeaderRow.alpha = if (frozen) 0.55f else 1f
                }

                moreHeaderRow.setOnClickListener {
                    if (frozen) return@setOnClickListener
                    moreExpanded = !moreExpanded
                    workbenchState.setMoreConditionsExpandedOverride(server, moreExpanded, presetId)
                    renderMoreHeader()
                }
                moreConditionsHeaderRefresher = { renderMoreHeader() }
                freezeListeners.add { renderMoreHeader() }
                renderMoreHeader()

                moreCard.addView(moreHeaderRow)
                moreCard.addView(moreBody)
                container.addView(moreCard)
            }
        } else {
            val card = OverlayButtons.sectionCard(context, appearance, compactDensity)
            val handledKeys = mutableSetOf<String>()
            val redirectAscField = fieldByKey[OverlayServantAscensionPolicy.KEY_REDIRECT] as? ParsedOverlayField.BoolField
            val performAscField = fieldByKey[OverlayServantAscensionPolicy.KEY_PERFORM] as? ParsedOverlayField.BoolField
            if (mode == "ServantLevel" && redirectAscField != null && performAscField != null) {
                handledKeys += OverlayServantAscensionPolicy.KEY_REDIRECT
                handledKeys += OverlayServantAscensionPolicy.KEY_PERFORM
                val initialRedirect = currentBool(OverlayServantAscensionPolicy.KEY_REDIRECT, redirectAscField.defaultValue)
                val initialPerform = currentBool(OverlayServantAscensionPolicy.KEY_PERFORM, performAscField.defaultValue)
                val initialMode = OverlayServantAscensionPolicy.modeFromBooleans(initialRedirect, initialPerform)
                if (!initialRedirect && initialPerform) {
                    OverlayServantAscensionPolicy.applyModeToDraft(
                        workbenchState,
                        server,
                        mode,
                        initialMode,
                        presetId,
                    )
                }
                val labels = resolveServantAscensionLabels(context, appearance, redirectAscField)
                card.addView(
                    TextView(context).apply {
                        text = labels.groupLabel
                        setTextColor(c.textSecondary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                        setTypeface(typeface, Typeface.BOLD)
                        setPadding(0, 0, 0, dp(context, if (compactDensity) 4 else 6))
                    },
                )
                val chipsFlow = OverlayFlowLayout(context, dp(context, 6), dp(context, 6)).apply {
                    setPadding(0, 0, 0, dp(context, 4))
                }
                val duplicateHintView = labels.duplicateHint?.let { hintText ->
                    TextView(context).apply {
                        text = hintText
                        setTextColor(c.textMuted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                        setPadding(0, dp(context, 2), 0, dp(context, 4))
                        visibility = if (initialMode == ServantAscensionMode.PERFORM) View.VISIBLE else View.GONE
                    }
                }
                val modeChoices = listOf(
                    ServantAscensionMode.NONE to labels.noneLabel,
                    ServantAscensionMode.REDIRECT to labels.redirectLabel,
                    ServantAscensionMode.PERFORM to labels.performLabel,
                )
                lateinit var renderAscensionChips: (Boolean) -> Unit
                renderAscensionChips = { isFrozen ->
                    chipsFlow.removeAllViews()
                    val activeMode = OverlayServantAscensionPolicy.modeFromBooleans(
                        currentBool(OverlayServantAscensionPolicy.KEY_REDIRECT, false),
                        currentBool(OverlayServantAscensionPolicy.KEY_PERFORM, false),
                    )
                    for ((optionMode, optionLabel) in modeChoices) {
                        val active = optionMode == activeMode
                        val chip = OverlayButtons.pillChip(
                            context = context,
                            appearance = appearance,
                            label = optionLabel,
                            selected = active,
                            compact = true,
                        ) {
                            if (frozen) return@pillChip
                            OverlayServantAscensionPolicy.applyModeToDraft(
                                workbenchState,
                                server,
                                mode,
                                optionMode,
                                presetId,
                            )
                            duplicateHintView?.visibility =
                                if (optionMode == ServantAscensionMode.PERFORM) View.VISIBLE else View.GONE
                            renderAscensionChips(frozen)
                            syncDependencies()
                        }
                        OverlayButtons.setButtonEnabled(chip, !isFrozen)
                        chipsFlow.addView(chip)
                    }
                }
                renderAscensionChips(frozen)
                choiceRefreshers.add(renderAscensionChips)
                card.addView(chipsFlow)
                if (duplicateHintView != null) {
                    card.addView(duplicateHintView)
                }
            }
            val fpBool = fieldByKey["should_fp_limit"] as? ParsedOverlayField.BoolField
            val fpNum = fieldByKey["fp_limit"] as? ParsedOverlayField.NumberField
            if (fpBool != null && fpNum != null) {
                handledKeys += "should_fp_limit"
                handledKeys += "fp_limit"
                val checkedInit = currentBool("should_fp_limit", fpBool.defaultValue)
                val numInit = currentLong("fp_limit", fpNum.defaultValue).coerceIn(fpNum.min, fpNum.max)
                val (toggleHandle, stepperHandle) = OverlayToggle.compactToggleStepperRow(
                    context = context,
                    appearance = appearance,
                    numFieldKey = "fp_limit",
                    label = fpBool.label,
                    initialChecked = checkedInit,
                    initialValue = numInit,
                    min = fpNum.min,
                    max = fpNum.max,
                    compactDensity = compactDensity,
                    onCheckedChanged = { checked ->
                        if (frozen) return@compactToggleStepperRow
                        workbenchState.updateDraftField(server, mode, "should_fp_limit", checked)
                        syncDependencies()
                    },
                    onValueChanged = { nextVal ->
                        if (frozen) return@compactToggleStepperRow
                        workbenchState.updateDraftField(server, mode, "fp_limit", nextVal)
                        onDraftMutated()
                    },
                )
                toggleHandle.setFrozen(frozen)
                stepperHandle.setFrozen(frozen)
                toggles["should_fp_limit"] = toggleHandle
                steppers["fp_limit"] = stepperHandle
                validators.add(stepperHandle.validate)
                card.addView(toggleHandle.root)
            }
            for (f in parsedFields) {
                if (f.key in handledKeys) continue
                addFieldControl(card, f)
            }
            container.addView(card)
        }

        syncDependencies()

        return object : InlineOptionsController {
            override val isBattleMode: Boolean = mode == "Battle"
            override fun hasResettableLimits(): Boolean = hasCustomBattleLimits()

            override fun resetLimits() {
                if (mode != "Battle" || frozen) return
                // Reset ONLY in the session draft; persisted store updates strictly on successful launch (Astra P2 #21).
                workbenchState.resetBattleLimitsInDraft(server, presetId)
                runLimitResetter?.invoke()
                listOf("mats", "ces").forEach { kind ->
                    val boolKey = "should_limit_$kind"
                    val numKey = "limit_$kind"
                    toggles[boolKey]?.setChecked(false)
                    steppers[numKey]?.setNumericValue(1L)
                }
                syncDependencies()
            }

            override fun setFrozen(isFrozen: Boolean) {
                frozen = isFrozen
                toggles.values.forEach { it.setFrozen(isFrozen) }
                steppers.values.forEach { it.setFrozen(isFrozen) }
                choiceRefreshers.forEach { it(isFrozen) }
                freezeListeners.forEach { it(isFrozen) }
                sqConfirmToggle?.setFrozen(isFrozen)
            }

            override fun validateAndCollect(): Pair<String, Map<String, Any>>? {
                val allValid = validators.map { it() }.all { it }
                if (!allValid) return null
                val json = JSONObject()
                val collected = linkedMapOf<String, Any>()
                for (field in parsedFields) {
                    val v = draft[field.key]
                    if (v != null) {
                        json.put(field.key, v)
                        collected[field.key] = v
                    }
                }
                return json.toString() to collected
            }

            override fun findFocusView(tag: Any): View? {
                for (handle in steppers.values) {
                    if (handle.inputView.tag == tag) return handle.inputView
                }
                return null
            }
        }
    }
}
