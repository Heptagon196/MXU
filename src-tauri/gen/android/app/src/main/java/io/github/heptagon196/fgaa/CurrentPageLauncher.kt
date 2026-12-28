package io.github.heptagon196.fgaa

import android.content.Context
import org.json.JSONObject

/**
 * Lightweight preference facade for overlay server and recent Battle config memory.
 *
 * Detection, form rendering, and launch coordination live in the focused modules under
 * `io.github.heptagon196.fgaa.overlay` (Astra Arch #30).
 */
internal object CurrentPageLauncher {
    private const val PREFS_NAME = "overlay-launcher"
    private const val PREF_SERVER = "server"
    private const val PREF_LAST_BATTLE_CONFIG_ID = "last_battle_config_id"

    internal val SUPPORTED_SERVERS = arrayOf("Cn", "Tw", "Jp", "Jp BFGO", "En", "En BFGO", "Kr")

    fun getServer(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, 0)
        val stored = prefs.getString(PREF_SERVER, "Cn")
        return if (stored != null && stored in SUPPORTED_SERVERS) stored else "Cn"
    }

    fun setServer(context: Context, server: String): String {
        require(server in SUPPORTED_SERVERS) { "Unsupported overlay server: $server" }
        context.getSharedPreferences(PREFS_NAME, 0).edit().putString(PREF_SERVER, server).apply()
        return server
    }

    fun getLastBattleConfigId(context: Context): String? =
        context.getSharedPreferences(PREFS_NAME, 0)
            .getString(PREF_LAST_BATTLE_CONFIG_ID, null)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }

    fun setLastBattleConfigId(context: Context, id: String) {
        if (id.isBlank()) return
        context.getSharedPreferences(PREFS_NAME, 0)
            .edit()
            .putString(PREF_LAST_BATTLE_CONFIG_ID, id)
            .apply()
    }

    /**
     * Extracts the underlying Battle config ID (`presetId` / `battle_config`) from an overlay
     * launcher template ID (`"<server>/Battle/<battleConfigId>"`) or raw battle config ID.
     * Returns `null` for non-Battle modes or blank IDs.
     */
    fun extractBattlePresetId(templateId: String, server: String, mode: String): String? {
        if (mode.trim() != "Battle") return null
        val trimmed = templateId.trim()
        if (trimmed.isEmpty()) return null
        val serverPrefix = "${server.trim()}/Battle/"
        if (server.isNotBlank() && trimmed.startsWith(serverPrefix)) {
            return trimmed.substring(serverPrefix.length).trim().takeIf { it.isNotEmpty() }
        }
        val marker = "/Battle/"
        val markerIndex = trimmed.indexOf(marker)
        if (markerIndex >= 0) {
            return trimmed.substring(markerIndex + marker.length).trim().takeIf { it.isNotEmpty() }
        }
        return trimmed
    }

    /** Extracts the underlying Battle config ID (`presetId`) from a catalog launcher [JSONObject]. */
    fun extractBattlePresetId(template: JSONObject): String? {
        val mode = template.optString("mode", "").trim()
        if (mode != "Battle") return null
        for (field in listOf("presetId", "battleConfigId", "battle_config")) {
            if (!template.isNull(field)) {
                val explicit = template.optString(field, "").trim()
                if (explicit.isNotEmpty()) return explicit
            }
        }
        val server = template.optString("server", "").trim()
        val id = template.optString("id", "").trim()
        return extractBattlePresetId(templateId = id, server = server, mode = mode)
    }
}
