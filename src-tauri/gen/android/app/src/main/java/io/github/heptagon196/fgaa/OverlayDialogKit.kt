package io.github.heptagon196.fgaa

import android.content.Context
import android.content.Intent
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons
import org.json.JSONArray
import org.json.JSONObject

/**
 * Slim shared drawing & JSON utility facade for Android native overlays.
 * Full dialog window management, layout, and widgets live in `io.github.heptagon196.fgaa.overlay`
 * and `io.github.heptagon196.fgaa.overlay.widgets` (Astra Arch #30).
 */
internal object OverlayDialogKit {
    fun dp(context: Context, value: Int): Int = OverlayButtons.dp(context, value)

    fun dpF(context: Context, value: Float): Float = OverlayButtons.dpF(context, value)

    fun JSONObject.optNonBlankString(key: String): String? {
        if (isNull(key)) return null
        return optString(key, "").trim().takeIf { it.isNotEmpty() }
    }

    fun JSONObject.optStringList(key: String): List<String> {
        val arr: JSONArray = optJSONArray(key) ?: return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                if (!arr.isNull(i)) {
                    arr.optString(i, "").trim().takeIf { it.isNotEmpty() }?.let(::add)
                }
            }
        }
    }

    fun openMainApp(context: Context) {
        runCatching {
            context.startActivity(
                Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
            )
        }.onFailure { android.util.Log.w("FGAA", "Unable to open FGAA main activity", it) }
    }

    fun roundedBg(
        context: Context,
        fillColor: Int,
        radiusDp: Float,
        strokeColor: Int? = null,
        strokeDp: Float = 1f,
    ): GradientDrawable = OverlayButtons.roundedBg(context, fillColor, radiusDp, strokeColor, strokeDp)

    fun statefulRoundedBg(
        context: Context,
        normalColor: Int,
        pressedColor: Int,
        radiusDp: Float,
        strokeColor: Int? = null,
        strokeDp: Float = 1f,
    ): StateListDrawable = OverlayButtons.statefulRoundedBg(context, normalColor, pressedColor, radiusDp, strokeColor, strokeDp)
}
