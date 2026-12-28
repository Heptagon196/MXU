package io.github.heptagon196.fgaa.overlay

import android.content.Context
import android.graphics.Typeface
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.CurrentPageLauncher
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.OverlayOptionFieldSpec
import io.github.heptagon196.fgaa.OverlayOptionsStore
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp
import io.github.heptagon196.fgaa.overlay.widgets.OverlayErrorBanner
import io.github.heptagon196.fgaa.overlay.widgets.OverlayFlowLayout
import io.github.heptagon196.fgaa.overlay.widgets.OverlayStepper
import io.github.heptagon196.fgaa.overlay.widgets.OverlayStepperHandle
import io.github.heptagon196.fgaa.overlay.widgets.OverlayToggle
import io.github.heptagon196.fgaa.overlay.widgets.OverlayToggleHandle
import kotlinx.serialization.json.JsonArray as KxJsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject as KxJsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import org.json.JSONArray
import org.json.JSONObject

/** Safe parsed representation of a single overlay template field (guards missing labels — Arch #32). */
internal sealed class ParsedOverlayField {
    abstract val key: String
    abstract val label: String

    data class BoolField(
        override val key: String,
        override val label: String,
        val defaultValue: Boolean,
    ) : ParsedOverlayField()

    data class NumberField(
        override val key: String,
        override val label: String,
        val defaultValue: Long,
        val min: Long,
        val max: Long,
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
        val validators = mutableListOf<() -> Boolean>()
        var sqBannerSlot: LinearLayout? = null
        var sqConfirmToggle: OverlayToggleHandle? = null
        var frozen = initiallyFrozen

        fun currentBool(key: String, fallback: Boolean = false): Boolean =
            (draft[key] as? Boolean) ?: fallback

        fun currentLong(key: String, fallback: Long = 0L): Long =
            (draft[key] as? Number)?.toLong() ?: fallback

        fun currentStr(key: String, fallback: String = ""): String =
            (draft[key] as? String) ?: fallback

        fun isDependentEnabled(key: String): Boolean = when (key) {
            "refill_count" -> currentStr("refill_resource", "none") != "none"
            "limit_runs", "limit_mats", "limit_ces" -> currentBool("should_$key", false)
            "fp_limit" -> currentBool("should_fp_limit", false)
            "max_gold_ember_set_size", "max_gold_ember_total_count" ->
                mode != "Lottery" || currentBool("receive_embers_when_gift_box_full", false)
            else -> true
        }

        fun hasCustomBattleLimits(): Boolean =
            mode == "Battle" && BATTLE_LIMIT_KINDS.any { kind ->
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
                handle.setEnabledState(isDependentEnabled(key))
            }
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
                    val initial = currentLong(key, field.defaultValue).coerceIn(field.min, field.max)
                    val stepper = OverlayStepper.compactStepperRow(
                        context = context,
                        appearance = appearance,
                        fieldKey = key,
                        label = field.label,
                        initialValue = initial,
                        min = field.min,
                        max = field.max,
                        compactDensity = compactDensity,
                    ) { nextValue ->
                        if (frozen) return@compactStepperRow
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
                    val chipsFlow = OverlayFlowLayout(context, dp(context, 6), dp(context, 6)).apply {
                        setPadding(0, 0, 0, dp(context, 4))
                    }
                    val hasNoneChoice = field.choices.any { it.first == "none" }
                    var selectedChoice = currentStr(key, field.defaultValue)
                    if (field.choices.none { it.first == selectedChoice }) {
                        selectedChoice = if (hasNoneChoice) "none" else field.defaultValue
                        workbenchState.updateDraftField(server, mode, key, selectedChoice, presetId)
                    }

                    lateinit var renderChoiceChips: (Boolean) -> Unit
                    renderChoiceChips = { isFrozen ->
                        chipsFlow.removeAllViews()
                        for ((choiceValue, choiceLabel) in field.choices) {
                            val active = choiceValue == selectedChoice
                            val chip = OverlayButtons.pillChip(
                                context = context,
                                appearance = appearance,
                                label = choiceLabel,
                                selected = active,
                                compact = true,
                            ) {
                                if (frozen) return@pillChip
                                selectedChoice = if (active && hasNoneChoice && choiceValue != "none") {
                                    "none"
                                } else {
                                    choiceValue
                                }
                                workbenchState.updateDraftField(server, mode, key, selectedChoice, presetId)
                                renderChoiceChips(frozen)
                                syncDependencies()
                            }
                            OverlayButtons.setButtonEnabled(chip, !isFrozen)
                            chipsFlow.addView(chip)
                        }
                    }
                    renderChoiceChips(frozen)
                    choiceRefreshers.add(renderChoiceChips)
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

            // Card 1: AP Refill (pill chips + explicit SQ warning slot + refill count + wait-for-AP)
            val apKeys = listOf("refill_resource", "refill_count", "wait_for_ap_regeneration")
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

            // Card 2: Compact single-line Battle Limits ([Switch + Label] + [− num +])
            val presentLimitKinds = BATTLE_LIMIT_KINDS.filter { kind ->
                "should_limit_$kind" in fieldByKey && "limit_$kind" in fieldByKey
            }
            if (presentLimitKinds.isNotEmpty()) {
                val limitsCard = OverlayButtons.sectionCard(context, appearance, compactDensity).apply {
                    (layoutParams as LinearLayout.LayoutParams).topMargin = dp(context, if (compactDensity) 6 else 8)
                }
                for (kind in presentLimitKinds) {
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
                    limitsCard.addView(toggleHandle.root)
                }
                container.addView(limitsCard)
            }

            // Future-proof remaining fields
            val extras = parsedFields.filter { it.key !in handledKeys }
            if (extras.isNotEmpty()) {
                val extraCard = OverlayButtons.sectionCard(context, appearance, compactDensity).apply {
                    (layoutParams as LinearLayout.LayoutParams).topMargin = dp(context, if (compactDensity) 6 else 8)
                }
                for (f in extras) addFieldControl(extraCard, f)
                container.addView(extraCard)
            }
        } else {
            val card = OverlayButtons.sectionCard(context, appearance, compactDensity)
            val handledKeys = mutableSetOf<String>()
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
                BATTLE_LIMIT_KINDS.forEach { kind ->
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
