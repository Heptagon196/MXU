package io.github.heptagon196.fgaa.overlay.widgets

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.OverlayColorMath
import io.github.heptagon196.fgaa.R
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp

/**
 * Inline banners for launch failures (preserving user draft — Astra P2 #21),
 * SQ / server-mismatch explicit confirmations (Astra P1 #10 & #12),
 * and dismissible abnormal stop notices (Astra P2 #23).
 */
internal object OverlayErrorBanner {
    fun infoBanner(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        text: String,
        toneColor: Int = appearance.colors.accent,
    ): TextView {
        val c = appearance.colors
        val fill = OverlayColorMath.blend(toneColor, c.bgSecondary, 0.10f)
        val stroke = OverlayColorMath.withAlpha(toneColor, 76)
        return TextView(context).apply {
            this.text = text
            setTextColor(c.textSecondary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setPadding(dp(context, 11), dp(context, 8), dp(context, 11), dp(context, 8))
            background = OverlayButtons.roundedBg(context, fill, 11f, stroke, 1f)
        }
    }

    /** Dismissible inline error banner inside the workbench right pane so launch failure keeps draft intact (P2 #21). */
    fun inlineErrorBanner(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        title: String,
        message: String,
        onDismiss: () -> Unit,
    ): LinearLayout {
        val c = appearance.colors
        val s = appearance.strings
        val banner = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(context, 11), dp(context, 8), dp(context, 4), dp(context, 8))
            background = OverlayButtons.roundedBg(
                context = context,
                fillColor = c.errorSoft,
                radiusDp = 11f,
                strokeColor = OverlayColorMath.withAlpha(c.error, 140),
                strokeDp = 1f,
            )
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(context, 8)
            }
        }
        val textCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            addView(
                TextView(context).apply {
                    text = title
                    setTextColor(c.error)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    setTypeface(typeface, Typeface.BOLD)
                },
            )
            addView(
                TextView(context).apply {
                    text = message
                    setTextColor(c.textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                    setPadding(0, dp(context, 2), 0, 0)
                },
            )
        }
        val dismissBtn = ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
            contentDescription = s.close
            setImageResource(R.drawable.fgaa_close)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(context, 11), dp(context, 11), dp(context, 11), dp(context, 11))
            imageTintList = ColorStateList.valueOf(c.error)
            background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
            setOnClickListener { if (isEnabled) onDismiss() }
        }
        banner.addView(textCol)
        banner.addView(dismissBtn)
        return banner
    }

    /** Resolves the explicit confirmation toggle action label (falling back to title only if blank — O-P1-2). */
    internal fun resolveConfirmLabel(confirmLabel: String, fallbackTitle: String): String =
        confirmLabel.trim().ifEmpty { fallbackTitle }

    /**
     * Explicit opt-in confirmation warning banner used for:
     * - Saint Quartz AP refill confirmation (Astra P1 #10)
     * - Preset server != foreground server confirmation (Astra P1 #12)
     */
    fun confirmationWarningBanner(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        title: String,
        warningText: String,
        confirmLabel: String,
        initialConfirmed: Boolean,
        enabled: Boolean = true,
        onConfirmedChanged: (Boolean) -> Unit,
    ): Pair<LinearLayout, OverlayToggleHandle> {
        val c = appearance.colors
        val card = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(context, 11), dp(context, 9), dp(context, 11), dp(context, 8))
            background = OverlayButtons.roundedBg(
                context = context,
                fillColor = c.warningSoft,
                radiusDp = 11f,
                strokeColor = OverlayColorMath.withAlpha(c.warning, 150),
                strokeDp = 1f,
            )
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = dp(context, 6)
            }
        }
        card.addView(
            TextView(context).apply {
                text = title
                setTextColor(c.warning)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setTypeface(typeface, Typeface.BOLD)
            },
        )
        card.addView(
            TextView(context).apply {
                text = warningText
                setTextColor(c.textPrimary)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setPadding(0, dp(context, 3), 0, dp(context, 4))
            },
        )
        val toggle = OverlayToggle.compactToggleRow(
            context = context,
            appearance = appearance,
            label = resolveConfirmLabel(confirmLabel, title),
            initialChecked = initialConfirmed,
            compactDensity = true,
            onChanged = onConfirmedChanged,
        )
        toggle.setFrozen(!enabled)
        card.addView(toggle.root)
        return card to toggle
    }

    /** Dismissible abnormal last-stop notice strip keyed by `runId` (Astra P2 #23) with >= 40dp close hit box. */
    fun abnormalStopBanner(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        localizedReason: String,
        topMarginDp: Int = 5,
        onDismiss: () -> Unit,
    ): LinearLayout {
        val c = appearance.colors
        val s = appearance.strings
        val notice = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(context, 8), dp(context, 4), dp(context, 2), dp(context, 4))
            background = OverlayButtons.roundedBg(
                context = context,
                fillColor = c.warningSoft,
                radiusDp = 8f,
                strokeColor = OverlayColorMath.withAlpha(c.warning, 120),
                strokeDp = 1f,
            )
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                if (topMarginDp > 0) topMargin = dp(context, topMarginDp)
            }
        }
        notice.addView(
            TextView(context).apply {
                text = "${s.lastStopNotice}: $localizedReason"
                setTextColor(c.textPrimary)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            },
        )
        val closeBtn = ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
            contentDescription = s.close
            setImageResource(R.drawable.fgaa_close)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(context, 12), dp(context, 12), dp(context, 12), dp(context, 12))
            imageTintList = ColorStateList.valueOf(c.textSecondary)
            background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 6f)
            setOnClickListener { if (isEnabled) onDismiss() }
        }
        notice.addView(closeBtn)
        return notice
    }
}
