package io.github.heptagon196.fgaa

import android.content.Context
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/** Pure JVM-testable key-value backing for [OverlayOptionsStore]. */
internal interface OverlayKeyValueStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String)

    /**
     * Synchronous durable write (`SharedPreferences.Editor.commit()`) used for critical
     * mid-run resource decrements (apples, SQ, run/mat/CE/FP limits) so abrupt process death
     * never silently restores already-consumed resources (Astra P1 #9).
     */
    fun putStringSync(key: String, value: String): Boolean {
        putString(key, value)
        return true
    }
}

/** Injectable shared Rust persistence bridge for per-preset Battle launcher options. */
internal interface SharedPresetOptionsBridge {
    fun load(presetId: String): String?
    fun save(presetId: String, optionsJson: String): Boolean
    fun applyConsumption(presetId: String, deltaJson: String): String?
}

/** Default Android bridge delegating safely to [NativeFgaBridge] JNI hooks. */
internal object NativeSharedPresetOptionsBridge : SharedPresetOptionsBridge {
    override fun load(presetId: String): String? =
        try {
            NativeFgaBridge.loadBattleLauncherOptionsSafe(presetId)
        } catch (_: LinkageError) {
            null
        }

    override fun save(presetId: String, optionsJson: String): Boolean =
        try {
            NativeFgaBridge.saveBattleLauncherOptionsSafe(presetId, optionsJson)
        } catch (_: LinkageError) {
            false
        }

    override fun applyConsumption(presetId: String, deltaJson: String): String? =
        try {
            NativeFgaBridge.applyBattleLauncherConsumptionSafe(presetId, deltaJson)
        } catch (_: LinkageError) {
            null
        }
}

/** SharedPreferences-backed implementation used on Android runtime. */
internal class SharedPrefsOverlayStorage(
    context: Context,
    prefsName: String = OverlayOptionsStore.PREFS_NAME,
) : OverlayKeyValueStorage {
    private val prefs = context.applicationContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }

    override fun putStringSync(key: String, value: String): Boolean =
        prefs.edit().putString(key, value).commit()
}

/** Field schema extracted from a launcher template so persisted values can be strictly validated. */
internal sealed class OverlayOptionFieldSpec {
    abstract val key: String

    data class BoolField(override val key: String, val defaultValue: Boolean) : OverlayOptionFieldSpec()
    data class NumberField(
        override val key: String,
        val defaultValue: Long,
        val min: Long,
        val max: Long,
    ) : OverlayOptionFieldSpec()

    data class ChoiceField(
        override val key: String,
        val defaultValue: String,
        val allowedChoices: List<String>,
    ) : OverlayOptionFieldSpec()
}

/** Positive consumption increments observed during a live current-page overlay run. */
internal data class OverlayConsumptionDelta(
    val refills: Int = 0,
    val runs: Int = 0,
    val materials: Int = 0,
    val ceDrops: Int = 0,
    val fpSummons: Int = 0,
) {
    val isEmpty: Boolean
        get() = refills <= 0 && runs <= 0 && materials <= 0 && ceDrops <= 0 && fpSummons <= 0

    val hasBattleConsumption: Boolean
        get() = refills > 0 || runs > 0 || materials > 0 || ceDrops > 0
}

/**
 * FGA-style persisted ephemeral options store keyed per `(server, mode)` for utility modes
 * and per `(server, "Battle", presetId)` for Battle configs (shared with Rust/external Agent
 * via [SharedPresetOptionsBridge]).
 *
 * Mirrors upstream FGA auto-decrement rules (`Refill.autoDecrement`, `AutoBattle.kt:226-235`,
 * `MaterialsTracker.autoDecrement`, `CEDropsTracker.autoDecrement`):
 * - `refill_count`: decremented live by consumed refills, clamped at `>= 0`; when remaining reaches `<= 0`,
 *   resets `refill_resource` to `"none"` (matching `should_limit_*` auto-disable) so subsequent launches
 *   never leave an apple highlighted at 0 (O-P0-3).
 * - `limit_runs` / `limit_mats` / `limit_ces` / `fp_limit`: when the corresponding `should_*` toggle
 *   is enabled, decremented by observed delta; when remaining reaches `<= 0`, resets count to `1`
 *   and disables the `should_*` toggle so subsequent runs never silently execute extra unwanted runs.
 */
internal class OverlayOptionsStore(
    private val storage: OverlayKeyValueStorage,
    private val sharedBridge: SharedPresetOptionsBridge? = null,
) {
    private val lock = Any()

    companion object {
        const val PREFS_NAME = "overlay-launcher-options"
        private const val LIMIT_MIN = 1L
        private const val LIMIT_MAX = 999L
        private val LEGACY_IMMUTABLE_KEYS = setOf("battle_config", "navigate_quest", "launchId")
        private val PRESET_IMMUTABLE_KEYS = setOf("battle_config", "launchId")
        private val CAMEL_TO_SNAKE_KEYS = mapOf(
            "refillResource" to "refill_resource",
            "refillCount" to "refill_count",
            "waitForApRegeneration" to "wait_for_ap_regeneration",
            "waitForAPRegeneration" to "wait_for_ap_regeneration",
            "shouldLimitRuns" to "should_limit_runs",
            "limitRuns" to "limit_runs",
            "shouldLimitMats" to "should_limit_mats",
            "limitMats" to "limit_mats",
            "shouldLimitCes" to "should_limit_ces",
            "shouldLimitCEs" to "should_limit_ces",
            "limitCes" to "limit_ces",
            "limitCEs" to "limit_ces",
            "navigateQuest" to "navigate_quest",
        )

        @Volatile private var sharedInstance: OverlayOptionsStore? = null

        private fun normalizeBattlePresetId(mode: String, presetId: String?): String? {
            if (mode.trim() != "Battle") return null
            return presetId?.trim()?.takeIf { it.isNotEmpty() }
        }

        fun storageKey(server: String, mode: String, presetId: String? = null): String {
            val normalizedServer = server.trim()
            val normalizedMode = mode.trim()
            val normalizedPreset = normalizeBattlePresetId(normalizedMode, presetId)
            return if (normalizedPreset != null) {
                "opts:$normalizedServer|Battle|$normalizedPreset"
            } else {
                "opts:$normalizedServer|$normalizedMode"
            }
        }

        fun shared(context: Context): OverlayOptionsStore =
            sharedInstance ?: synchronized(this) {
                sharedInstance ?: OverlayOptionsStore(
                    storage = SharedPrefsOverlayStorage(context.applicationContext),
                    sharedBridge = NativeSharedPresetOptionsBridge,
                ).also { sharedInstance = it }
            }
    }

    fun loadRaw(server: String, mode: String, presetId: String? = null): JsonObject = synchronized(lock) {
        loadRawLocked(server, mode, presetId)
    }

    /**
     * Loads the effective baseline for `(server, mode, presetId)`: for Battle presets with a
     * [sharedBridge], prefers fresh shared Rust JSON so external Agent edits or decrements are
     * reflected immediately, falling back to local storage if the bridge returns null/empty.
     */
    fun loadEffectiveRaw(server: String, mode: String, presetId: String? = null): JsonObject = synchronized(lock) {
        loadEffectiveRawLocked(server, mode, presetId)
    }

    /**
     * Hydrates initial option values for a launcher template by merging persisted options
     * (preferring fresh shared Rust JSON for Battle presets) over template defaults with strict
     * bounds clamping and allowed-choice validation (e.g. if `hide_sq_in_ap_resources` removed
     * `"SQ"`, falls back safely to `"none"`).
     */
    fun hydrateForTemplate(
        server: String,
        mode: String,
        fields: List<OverlayOptionFieldSpec>,
        presetId: String? = null,
    ): Map<String, Any> {
        val persisted = loadEffectiveRaw(server, mode, presetId)
        val result = linkedMapOf<String, Any>()
        for (spec in fields) {
            val raw = persisted[spec.key] as? JsonPrimitive
            when (spec) {
                is OverlayOptionFieldSpec.BoolField -> {
                    val value = raw?.takeIf { !it.isString }?.booleanOrNull ?: spec.defaultValue
                    result[spec.key] = value
                }
                is OverlayOptionFieldSpec.NumberField -> {
                    val value = raw?.takeIf { !it.isString }?.longOrNull
                        ?.coerceIn(spec.min, spec.max)
                        ?: spec.defaultValue.coerceIn(spec.min, spec.max)
                    result[spec.key] = value
                }
                is OverlayOptionFieldSpec.ChoiceField -> {
                    val candidate = raw?.takeIf { it.isString }?.contentOrNull
                    val value = when {
                        candidate != null && candidate in spec.allowedChoices -> candidate
                        candidate != null && "none" in spec.allowedChoices -> "none"
                        spec.defaultValue in spec.allowedChoices -> spec.defaultValue
                        else -> spec.allowedChoices.firstOrNull() ?: spec.defaultValue
                    }
                    result[spec.key] = value
                }
            }
        }
        val normalizedMode = mode.trim()
        if (normalizedMode == "Battle" && result.containsKey("refill_resource") && result.containsKey("refill_count")) {
            val res = result["refill_resource"] as? String ?: "none"
            val cnt = (result["refill_count"] as? Number)?.toLong() ?: 0L
            val resSpec = fields.filterIsInstance<OverlayOptionFieldSpec.ChoiceField>()
                .firstOrNull { it.key == "refill_resource" }
            val cntSpec = fields.filterIsInstance<OverlayOptionFieldSpec.NumberField>()
                .firstOrNull { it.key == "refill_count" }
            if (res != "none" && cnt <= 0L && resSpec != null && "none" in resSpec.allowedChoices) {
                result["refill_resource"] = "none"
                if (cntSpec != null && 0L in cntSpec.min..cntSpec.max) {
                    result["refill_count"] = 0L
                }
            } else if (res == "none" && cnt != 0L && cntSpec != null && 0L in cntSpec.min..cntSpec.max) {
                result["refill_count"] = 0L
            }
        } else if (
            normalizedMode == "ServantLevel" &&
            result["level_redirect_servant_ascension"] == false &&
            result["level_perform_servant_ascension"] == true
        ) {
            // Engine ignores shouldPerformAscension when shouldRedirectAscension is false (AutoServantLevel.kt:186-200).
            result["level_perform_servant_ascension"] = false
        }
        return result
    }

    /**
     * Persists edited option values for `(server, mode, presetId)`, stripping immutable template keys.
     * Pass [synchronous] = true when saving right before launching so subsequent consumption
     * decrements always observe a flushed baseline.
     * For Battle presets with a [sharedBridge], also mirrors canonical snake_case JSON to Rust so
     * external Agents immediately observe the user's overlay settings.
     */
    fun saveValues(
        server: String,
        mode: String,
        values: Map<String, Any>,
        synchronous: Boolean = false,
        presetId: String? = null,
    ) = synchronized(lock) {
        val normalizedMode = mode.trim()
        val normalizedPreset = normalizeBattlePresetId(normalizedMode, presetId)
        val immutableKeys = if (normalizedPreset != null) PRESET_IMMUTABLE_KEYS else LEGACY_IMMUTABLE_KEYS
        val current = if (normalizedPreset != null) {
            loadEffectiveRawLocked(server, normalizedMode, normalizedPreset)
        } else {
            loadRawLocked(server, normalizedMode, null)
        }
        val normalizedValues = linkedMapOf<String, Any>()
        values.forEach { (rawKey, v) ->
            val key = CAMEL_TO_SNAKE_KEYS[rawKey] ?: rawKey
            if (key in immutableKeys) return@forEach
            if (rawKey == key || key !in normalizedValues) {
                normalizedValues[key] = v
            }
        }
        val merged = buildJsonObject {
            current.forEach { (k, v) ->
                if (k !in immutableKeys && k !in normalizedValues) put(k, v)
            }
            normalizedValues.forEach { (k, v) ->
                when (v) {
                    is Boolean -> put(k, v)
                    is Int -> put(k, v.toLong())
                    is Long -> put(k, v)
                    is Number -> put(k, v.toLong())
                    is String -> put(k, v)
                }
            }
        }
        val key = storageKey(server, normalizedMode, normalizedPreset)
        val serialized = merged.toString()
        if (synchronous) {
            storage.putStringSync(key, serialized)
        } else {
            storage.putString(key, serialized)
        }
        val bridge = sharedBridge
        if (normalizedPreset != null && bridge != null) {
            val sharedJson = buildSharedBattleOptionsJson(merged)
            runCatching { bridge.save(normalizedPreset, sharedJson) }
        }
    }

    /** Resets Battle limit toggles & counts in persisted storage, leaving other options untouched. */
    fun resetBattleLimits(server: String, presetId: String? = null) = synchronized(lock) {
        val normalizedPreset = normalizeBattlePresetId("Battle", presetId)
        val current = if (normalizedPreset != null) {
            loadEffectiveRawLocked(server, "Battle", normalizedPreset)
        } else {
            loadRawLocked(server, "Battle", null)
        }
        if (current.isEmpty()) return@synchronized
        val updated = buildJsonObject {
            current.forEach { (k, v) -> put(k, v) }
            put("should_limit_runs", false)
            put("limit_runs", LIMIT_MIN)
            put("should_limit_mats", false)
            put("limit_mats", LIMIT_MIN)
            put("should_limit_ces", false)
            put("limit_ces", LIMIT_MIN)
        }
        storage.putString(storageKey(server, "Battle", normalizedPreset), updated.toString())
        val bridge = sharedBridge
        if (normalizedPreset != null && bridge != null) {
            val sharedJson = buildSharedBattleOptionsJson(updated)
            runCatching { bridge.save(normalizedPreset, sharedJson) }
        }
    }

    /** Alias matching the shared per-preset consumption contract. */
    fun applyConsumptionDelta(
        server: String,
        mode: String,
        delta: OverlayConsumptionDelta,
        presetId: String? = null,
    ): Boolean = applyConsumption(server, mode, delta, presetId)

    /**
     * Applies observed live resource/run/drop deltas to persisted options for `(server, mode, presetId)`.
     * Always persists synchronously (`commit()`) so sudden process death cannot lose recorded consumption.
     * For Battle presets with a [sharedBridge], also mirrors the delta to Rust via
     * [SharedPresetOptionsBridge.applyConsumption].
     * Returns true if persisted state changed.
     */
    fun applyConsumption(
        server: String,
        mode: String,
        delta: OverlayConsumptionDelta,
        presetId: String? = null,
    ): Boolean {
        if (delta.isEmpty) return false
        return synchronized(lock) {
            val normalizedMode = mode.trim()
            val normalizedPreset = normalizeBattlePresetId(normalizedMode, presetId)
            val key = storageKey(server, normalizedMode, normalizedPreset)
            val localCurrent = loadRawLocked(server, normalizedMode, normalizedPreset)
            val current = if (localCurrent.isNotEmpty() || normalizedPreset == null) {
                localCurrent
            } else {
                loadFromBridgeLocked(normalizedPreset) ?: JsonObject(emptyMap())
            }
            var changed = false

            if (current.isNotEmpty()) {
                val mutable = LinkedHashMap<String, JsonPrimitive>(current.size + 4)
                current.forEach { (k, v) ->
                    if (v is JsonPrimitive) mutable[k] = v
                }

                fun getBool(field: String): Boolean =
                    mutable[field]?.takeIf { !it.isString }?.booleanOrNull == true

                fun getLong(field: String): Long? =
                    mutable[field]?.takeIf { !it.isString }?.longOrNull

                fun getStr(field: String): String? =
                    mutable[field]?.takeIf { it.isString }?.contentOrNull

                fun decrementLimit(toggleKey: String, countKey: String, amount: Int) {
                    if (amount <= 0 || !getBool(toggleKey)) return
                    val existing = getLong(countKey) ?: return
                    val remaining = existing - amount.toLong()
                    if (remaining <= 0L) {
                        mutable[countKey] = JsonPrimitive(LIMIT_MIN)
                        mutable[toggleKey] = JsonPrimitive(false)
                    } else {
                        mutable[countKey] = JsonPrimitive(remaining.coerceIn(LIMIT_MIN, LIMIT_MAX))
                    }
                    changed = true
                }

                if (normalizedMode == "Battle") {
                    if (delta.refills > 0) {
                        val resource = getStr("refill_resource") ?: "none"
                        val existingCount = getLong("refill_count")
                        if (resource != "none" && existingCount != null) {
                            val nextCount = (existingCount - delta.refills.toLong()).coerceAtLeast(0L)
                            if (nextCount != existingCount) {
                                mutable["refill_count"] = JsonPrimitive(nextCount)
                                changed = true
                            }
                            if (nextCount <= 0L) {
                                mutable["refill_resource"] = JsonPrimitive("none")
                                changed = true
                            }
                        }
                    }
                    decrementLimit("should_limit_runs", "limit_runs", delta.runs)
                    decrementLimit("should_limit_mats", "limit_mats", delta.materials)
                    decrementLimit("should_limit_ces", "limit_ces", delta.ceDrops)
                } else if (normalizedMode == "FP") {
                    decrementLimit("should_fp_limit", "fp_limit", delta.fpSummons)
                }

                if (changed) {
                    val serialized = buildJsonObject {
                        mutable.forEach { (k, v) -> put(k, v) }
                    }.toString()
                    storage.putStringSync(key, serialized)
                }
            }

            val bridge = sharedBridge
            if (normalizedPreset != null && bridge != null && delta.hasBattleConsumption) {
                val deltaJson = buildConsumptionDeltaJson(delta)
                val bridgeReply = runCatching {
                    bridge.applyConsumption(normalizedPreset, deltaJson)
                }.getOrNull()?.trim().orEmpty()
                if (bridgeReply.isNotEmpty()) {
                    val normalizedReply = parseAndNormalizeJson(bridgeReply, allowNavigateQuest = true)
                    if (normalizedReply != null && normalizedReply.isNotEmpty()) {
                        val replyResource = (normalizedReply["refill_resource"] as? JsonPrimitive)
                            ?.takeIf { it.isString }?.contentOrNull
                        val replyCount = (normalizedReply["refill_count"] as? JsonPrimitive)
                            ?.takeIf { !it.isString }?.longOrNull
                        val needsRefillReset = delta.refills > 0 &&
                            replyResource != null &&
                            replyResource != "none" &&
                            replyCount != null &&
                            replyCount <= 0L
                        val effectiveReply = if (needsRefillReset) {
                            buildJsonObject {
                                normalizedReply.forEach { (k, v) ->
                                    when (k) {
                                        "refill_resource" -> put(k, "none")
                                        "refill_count" -> put(k, 0L)
                                        else -> put(k, v)
                                    }
                                }
                            }
                        } else {
                            normalizedReply
                        }
                        storage.putStringSync(key, effectiveReply.toString())
                        if (needsRefillReset) {
                            val sharedJson = buildSharedBattleOptionsJson(effectiveReply)
                            runCatching { bridge.save(normalizedPreset, sharedJson) }
                        }
                        if (effectiveReply != current) {
                            changed = true
                        }
                    }
                }
            }
            changed
        }
    }

    private fun loadEffectiveRawLocked(server: String, mode: String, presetId: String?): JsonObject {
        val normalizedMode = mode.trim()
        val normalizedPreset = normalizeBattlePresetId(normalizedMode, presetId)
        if (normalizedPreset != null) {
            val fromBridge = loadFromBridgeLocked(normalizedPreset)
            if (fromBridge != null && fromBridge.isNotEmpty()) {
                return fromBridge
            }
        }
        return loadRawLocked(server, normalizedMode, normalizedPreset)
    }

    private fun loadFromBridgeLocked(presetId: String): JsonObject? {
        val bridge = sharedBridge ?: return null
        val raw = runCatching { bridge.load(presetId) }.getOrNull()?.trim().orEmpty()
        if (raw.isEmpty()) return null
        return parseAndNormalizeJson(raw, allowNavigateQuest = true)
    }

    private fun loadRawLocked(server: String, mode: String, presetId: String?): JsonObject {
        val normalizedMode = mode.trim()
        val normalizedPreset = normalizeBattlePresetId(normalizedMode, presetId)
        val allowNavigateQuest = normalizedPreset != null
        val raw = storage.getString(storageKey(server, normalizedMode, normalizedPreset))?.trim().orEmpty()
        if (raw.isNotEmpty()) {
            return parseAndNormalizeJson(raw, allowNavigateQuest) ?: JsonObject(emptyMap())
        }
        // First-read seed from legacy `(server, "Battle")` when no per-preset entry exists yet.
        // Never mutates the legacy key or any other preset's storage entry.
        if (normalizedPreset != null) {
            val legacyRaw = storage.getString(storageKey(server, "Battle", null))?.trim().orEmpty()
            if (legacyRaw.isNotEmpty()) {
                return parseAndNormalizeJson(legacyRaw, allowNavigateQuest = true) ?: JsonObject(emptyMap())
            }
        }
        return JsonObject(emptyMap())
    }

    private fun parseAndNormalizeJson(raw: String, allowNavigateQuest: Boolean): JsonObject? {
        val parsed = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
            ?: return null
        val immutableKeys = if (allowNavigateQuest) PRESET_IMMUTABLE_KEYS else LEGACY_IMMUTABLE_KEYS
        val normalized = LinkedHashMap<String, kotlinx.serialization.json.JsonElement>(parsed.size)
        // Prefer exact snake_case keys first.
        parsed.forEach { (k, v) ->
            if (k !in CAMEL_TO_SNAKE_KEYS && k !in immutableKeys) {
                normalized[k] = v
            }
        }
        // Accept camelCase aliases when the canonical snake_case key wasn't explicitly set.
        parsed.forEach { (k, v) ->
            val mapped = CAMEL_TO_SNAKE_KEYS[k] ?: return@forEach
            if (mapped !in immutableKeys && mapped !in normalized) {
                normalized[mapped] = v
            }
        }
        return JsonObject(normalized)
    }

    private fun buildSharedBattleOptionsJson(source: JsonObject): String {
        fun str(key: String, default: String): String =
            (source[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
                ?.takeIf { it.isNotEmpty() } ?: default

        fun bool(key: String, default: Boolean): Boolean =
            (source[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: default

        fun longVal(key: String, default: Long, min: Long, max: Long): Long =
            (source[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
                ?.coerceIn(min, max) ?: default

        return buildJsonObject {
            put("refill_resource", str("refill_resource", "none"))
            put("refill_count", longVal("refill_count", 0L, 0L, LIMIT_MAX))
            put("wait_for_ap_regeneration", bool("wait_for_ap_regeneration", false))
            put("should_limit_runs", bool("should_limit_runs", false))
            put("limit_runs", longVal("limit_runs", LIMIT_MIN, LIMIT_MIN, LIMIT_MAX))
            put("should_limit_mats", bool("should_limit_mats", false))
            put("limit_mats", longVal("limit_mats", LIMIT_MIN, LIMIT_MIN, LIMIT_MAX))
            put("should_limit_ces", bool("should_limit_ces", false))
            put("limit_ces", longVal("limit_ces", LIMIT_MIN, LIMIT_MIN, LIMIT_MAX))
            put("navigate_quest", bool("navigate_quest", false))
        }.toString()
    }

    private fun buildConsumptionDeltaJson(delta: OverlayConsumptionDelta): String = buildJsonObject {
        put("refills", delta.refills.coerceAtLeast(0))
        put("runs", delta.runs.coerceAtLeast(0))
        put("materials", delta.materials.coerceAtLeast(0))
        put("ceDrops", delta.ceDrops.coerceAtLeast(0))
    }.toString()
}
