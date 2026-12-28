package io.github.heptagon196.fgaa.overlay.widgets

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.TouchDelegate
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.OverlayColorMath
import io.github.heptagon196.fgaa.R
import kotlin.math.roundToInt

/** Simple horizontal wrapping flow container for pill chips and badge rows without horizontal overflow. */
internal class OverlayFlowLayout(
    context: Context,
    private val horizontalGapPx: Int,
    private val verticalGapPx: Int,
) : ViewGroup(context) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val widthLimit = if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.UNSPECIFIED) {
            Int.MAX_VALUE
        } else {
            MeasureSpec.getSize(widthMeasureSpec)
        }
        val availWidth = (widthLimit - paddingLeft - paddingRight).coerceAtLeast(0)
        var lineWidth = 0
        var lineHeight = 0
        var totalHeight = paddingTop + paddingBottom
        var maxLineWidth = 0
        val childWidthSpec = if (availWidth > 0 && availWidth < Int.MAX_VALUE) {
            MeasureSpec.makeMeasureSpec(availWidth, MeasureSpec.AT_MOST)
        } else {
            MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
        }
        val childHeightSpec = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)

        for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (child.visibility == View.GONE) continue
            child.measure(childWidthSpec, childHeightSpec)
            val cw = child.measuredWidth
            val ch = child.measuredHeight
            if (lineWidth > 0 && lineWidth + horizontalGapPx + cw > availWidth) {
                totalHeight += lineHeight + verticalGapPx
                maxLineWidth = maxOf(maxLineWidth, lineWidth)
                lineWidth = cw
                lineHeight = ch
            } else {
                if (lineWidth > 0) lineWidth += horizontalGapPx
                lineWidth += cw
                lineHeight = maxOf(lineHeight, ch)
            }
        }
        if (lineHeight > 0) {
            totalHeight += lineHeight
            maxLineWidth = maxOf(maxLineWidth, lineWidth)
        }
        val measuredW = resolveSize(maxLineWidth + paddingLeft + paddingRight, widthMeasureSpec)
        val measuredH = resolveSize(totalHeight, heightMeasureSpec)
        setMeasuredDimension(measuredW, measuredH)
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        val availWidth = (r - l - paddingLeft - paddingRight).coerceAtLeast(0)
        var x = paddingLeft
        var y = paddingTop
        var lineHeight = 0

        for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (child.visibility == View.GONE) continue
            val cw = child.measuredWidth
            val ch = child.measuredHeight
            if (x > paddingLeft && (x - paddingLeft) + cw > availWidth) {
                x = paddingLeft
                y += lineHeight + verticalGapPx
                lineHeight = 0
            }
            child.layout(x, y, x + cw, y + ch)
            x += cw + horizontalGapPx
            lineHeight = maxOf(lineHeight, ch)
        }
    }
}

/** Handle allowing callers to update dynamic button labels (e.g. `开始 · 10 局`) and enabled state cleanly. */
internal data class OverlayPrimaryButtonHandle(
    val root: LinearLayout,
    val labelView: TextView,
) {
    fun setLabel(text: String) {
        labelView.text = text
        root.contentDescription = text
    }

    fun setEnabledState(enabled: Boolean) {
        OverlayButtons.setButtonEnabled(root, enabled)
    }
}

internal data class OverlayTabSpec(
    val label: String,
    val iconRes: Int,
    val countBadge: Int? = null,
)

/**
 * MXU-styled native Android button, chip, card, and touch-target primitives (Astra P2 #18 & #19).
 * Uses `>= 40–44dp` effective hit targets via transparent padding and `TouchDelegate` without
 * inflating visual icon sizes.
 */
internal object OverlayButtons {
    fun dp(context: Context, value: Int): Int =
        (value * context.resources.displayMetrics.density).roundToInt()

    fun dpF(context: Context, value: Float): Float =
        value * context.resources.displayMetrics.density

    fun roundedBg(
        context: Context,
        fillColor: Int,
        radiusDp: Float,
        strokeColor: Int? = null,
        strokeDp: Float = 1f,
    ): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        setColor(fillColor)
        cornerRadius = dpF(context, radiusDp)
        if (strokeColor != null && strokeDp > 0f) {
            setStroke(dpF(context, strokeDp).roundToInt().coerceAtLeast(1), strokeColor)
        }
    }

    fun statefulRoundedBg(
        context: Context,
        normalColor: Int,
        pressedColor: Int,
        radiusDp: Float,
        strokeColor: Int? = null,
        strokeDp: Float = 1f,
    ): StateListDrawable = StateListDrawable().apply {
        addState(
            intArrayOf(android.R.attr.state_pressed),
            roundedBg(context, pressedColor, radiusDp, strokeColor, strokeDp),
        )
        addState(
            intArrayOf(),
            roundedBg(context, normalColor, radiusDp, strokeColor, strokeDp),
        )
    }

    fun setButtonEnabled(view: View, enabled: Boolean) {
        view.isEnabled = enabled
        view.alpha = if (enabled) 1f else 0.45f
    }

    /** Expands [target]'s effective touch hit box inside [parent] to at least [minWidthDp] × [minHeightDp]. */
    fun expandTouchTarget(parent: View, target: View, minWidthDp: Int = 40, minHeightDp: Int = 40) {
        val minW = dp(target.context, minWidthDp)
        val minH = dp(target.context, minHeightDp)
        parent.post {
            val hit = Rect()
            target.getHitRect(hit)
            val dx = ((minW - hit.width()).coerceAtLeast(0) + 1) / 2
            val dy = ((minH - hit.height()).coerceAtLeast(0) + 1) / 2
            if (dx > 0 || dy > 0) {
                hit.inset(-dx, -dy)
                parent.touchDelegate = TouchDelegate(hit, target)
            }
        }
    }

    fun dividerView(context: Context, color: Int): View = View(context).apply {
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(context, 1).coerceAtLeast(1),
        )
        setBackgroundColor(color)
    }

    fun verticalDividerView(context: Context, color: Int): View = View(context).apply {
        layoutParams = LinearLayout.LayoutParams(
            dp(context, 1).coerceAtLeast(1),
            LinearLayout.LayoutParams.MATCH_PARENT,
        )
        setBackgroundColor(color)
    }

    fun sectionCard(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        compactDensity: Boolean = false,
    ): LinearLayout {
        val c = appearance.colors
        val padH = dp(context, if (compactDensity) 9 else 11)
        val padV = dp(context, if (compactDensity) 7 else 9)
        return LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padH, padV, padH, padV)
            background = roundedBg(context, c.bgPrimary, 12f, c.border, 1f)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
    }

    /** Header/toolbar icon button with a full `>= 40dp` hit box via comfortable inner padding (Astra P2 #19). */
    fun iconButton(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        iconRes: Int,
        description: String,
        sizeDp: Int = 40,
        iconPaddingDp: Int = 11,
        tintColor: Int = appearance.colors.textSecondary,
        onClick: () -> Unit,
    ): ImageButton {
        val c = appearance.colors
        val px = dp(context, sizeDp.coerceAtLeast(40))
        val pad = dp(context, iconPaddingDp)
        return ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(px, px)
            contentDescription = description
            setImageResource(iconRes)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(pad, pad, pad, pad)
            imageTintList = ColorStateList.valueOf(tintColor)
            background = statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 10f)
            setOnClickListener { if (isEnabled) onClick() }
        }
    }

    /** Primary CTA button with `>= 44dp` touch target height and contrast-safe `onAccent` ink (Astra P2 #19). */
    fun primaryButton(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        label: String,
        iconRes: Int? = null,
        fullWidth: Boolean = false,
        compact: Boolean = false,
        onClick: () -> Unit,
    ): OverlayPrimaryButtonHandle {
        val c = appearance.colors
        val pressed = OverlayColorMath.blend(Color.BLACK, c.accent, 0.14f)
        val labelView = TextView(context).apply {
            text = label
            setTextColor(c.onAccent)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, if (compact) 12.5f else 13f)
            setTypeface(typeface, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        val root = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumHeight = dp(context, 44)
            setPadding(
                dp(context, if (compact) 15 else 18),
                dp(context, 8),
                dp(context, if (compact) 15 else 18),
                dp(context, 8),
            )
            background = statefulRoundedBg(context, c.accent, pressed, 11f)
            isClickable = true
            isFocusable = true
            contentDescription = label
            layoutParams = LinearLayout.LayoutParams(
                if (fullWidth) LinearLayout.LayoutParams.MATCH_PARENT else LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            if (iconRes != null) {
                addView(
                    ImageView(context).apply {
                        setImageResource(iconRes)
                        imageTintList = ColorStateList.valueOf(c.onAccent)
                        layoutParams = LinearLayout.LayoutParams(dp(context, 15), dp(context, 15)).apply {
                            marginEnd = dp(context, 6)
                        }
                    },
                )
            }
            addView(labelView)
            setOnClickListener { if (isEnabled) onClick() }
        }
        return OverlayPrimaryButtonHandle(root = root, labelView = labelView)
    }

    fun secondaryButton(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        label: String,
        iconRes: Int? = null,
        fullWidth: Boolean = false,
        compact: Boolean = false,
        surfaceColor: Int = appearance.colors.bgSecondary,
        textColor: Int = appearance.colors.textPrimary,
        borderColor: Int = appearance.colors.border,
        onClick: () -> Unit,
    ): LinearLayout {
        val c = appearance.colors
        return LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumHeight = dp(context, 40)
            setPadding(
                dp(context, if (compact) 12 else 14),
                dp(context, 7),
                dp(context, if (compact) 12 else 14),
                dp(context, 7),
            )
            background = statefulRoundedBg(context, surfaceColor, c.bgHover, 10f, borderColor, 1f)
            isClickable = true
            isFocusable = true
            contentDescription = label
            layoutParams = LinearLayout.LayoutParams(
                if (fullWidth) LinearLayout.LayoutParams.MATCH_PARENT else LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            if (iconRes != null) {
                addView(
                    ImageView(context).apply {
                        setImageResource(iconRes)
                        imageTintList = ColorStateList.valueOf(textColor)
                        layoutParams = LinearLayout.LayoutParams(dp(context, 14), dp(context, 14)).apply {
                            marginEnd = dp(context, 6)
                        }
                    },
                )
            }
            addView(
                TextView(context).apply {
                    text = label
                    setTextColor(textColor)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, if (compact) 12f else 12.5f)
                    setTypeface(typeface, Typeface.BOLD)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                },
            )
            setOnClickListener { if (isEnabled) onClick() }
        }
    }

    /** Utility/choice pill chip with `>= 36–40dp` comfortable tap height (Astra P2 #19). */
    fun pillChip(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        label: String,
        selected: Boolean,
        leadingDotColor: Int? = null,
        trailingIconRes: Int? = null,
        compact: Boolean = false,
        onClick: (() -> Unit)? = null,
    ): LinearLayout {
        val c = appearance.colors
        val fill = if (selected) c.accent else c.bgSecondary
        val pressed = if (selected) OverlayColorMath.blend(Color.BLACK, c.accent, 0.14f) else c.bgHover
        val fg = if (selected) c.onAccent else c.textSecondary
        val stroke = if (selected) null else c.border
        val padH = if (compact) 10 else 12
        val padV = if (compact) 7 else 8
        return LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(context, if (compact) 36 else 40)
            setPadding(dp(context, padH), dp(context, padV), dp(context, padH), dp(context, padV))
            background = if (onClick != null) {
                statefulRoundedBg(context, fill, pressed, 999f, stroke, 1f)
            } else {
                roundedBg(context, fill, 999f, stroke, 1f)
            }
            if (leadingDotColor != null) {
                addView(
                    View(context).apply {
                        layoutParams = LinearLayout.LayoutParams(dp(context, 6), dp(context, 6)).apply {
                            marginEnd = dp(context, 5)
                        }
                        background = GradientDrawable().apply {
                            shape = GradientDrawable.OVAL
                            setColor(leadingDotColor)
                        }
                    },
                )
            }
            addView(
                TextView(context).apply {
                    text = label
                    setTextColor(fg)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, if (compact) 11.5f else 12f)
                    setTypeface(typeface, if (selected) Typeface.BOLD else Typeface.NORMAL)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                },
            )
            if (trailingIconRes != null) {
                addView(
                    ImageView(context).apply {
                        setImageResource(trailingIconRes)
                        imageTintList = ColorStateList.valueOf(fg)
                        layoutParams = LinearLayout.LayoutParams(dp(context, 13), dp(context, 13)).apply {
                            marginStart = dp(context, 4)
                        }
                    },
                )
            }
            if (onClick != null) {
                isClickable = true
                isFocusable = true
                setOnClickListener { if (isEnabled) onClick() }
            }
        }
    }

    fun badgePill(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        text: String,
        accented: Boolean = false,
        warning: Boolean = false,
    ): TextView {
        val c = appearance.colors
        val fg = when {
            warning -> c.warning
            accented -> c.accentText
            else -> c.textSecondary
        }
        val bg = when {
            warning -> c.warningSoft
            accented -> c.accentLight
            else -> c.bgTertiary
        }
        val stroke = when {
            warning -> OverlayColorMath.withAlpha(c.warning, 140)
            accented -> OverlayColorMath.withAlpha(c.accent, 90)
            else -> c.border
        }
        return TextView(context).apply {
            this.text = text
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(fg)
            setPadding(dp(context, 6), dp(context, 2), dp(context, 6), dp(context, 2))
            background = roundedBg(context, bg, 999f, stroke, 1f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
    }

    fun segmentedTabs(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        tabs: List<OverlayTabSpec>,
        activeIndex: Int,
        enabled: Boolean = true,
        onSelect: (Int) -> Unit,
    ): LinearLayout {
        val c = appearance.colors
        return LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(context, 3), dp(context, 3), dp(context, 3), dp(context, 3))
            background = roundedBg(context, c.bgTertiary, 11f, c.border, 1f)
            alpha = if (enabled) 1f else 0.55f
            tabs.forEachIndexed { index, spec ->
                val active = index == activeIndex
                val fg = if (active) c.onAccent else c.textSecondary
                val tabBtn = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER
                    minimumHeight = dp(context, 36)
                    setPadding(dp(context, 8), dp(context, 5), dp(context, 8), dp(context, 5))
                    background = if (active) {
                        roundedBg(context, c.accent, 8f)
                    } else {
                        statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
                    }
                    isClickable = enabled
                    isFocusable = enabled
                    isEnabled = enabled
                    isSelected = active
                    contentDescription = spec.label
                    addView(
                        ImageView(context).apply {
                            setImageResource(spec.iconRes)
                            imageTintList = ColorStateList.valueOf(fg)
                            layoutParams = LinearLayout.LayoutParams(dp(context, 13), dp(context, 13)).apply {
                                marginEnd = dp(context, 5)
                            }
                        },
                    )
                    addView(
                        TextView(context).apply {
                            text = if (spec.countBadge != null && spec.countBadge > 0) {
                                "${spec.label} (${spec.countBadge})"
                            } else {
                                spec.label
                            }
                            setTextColor(fg)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                            setTypeface(typeface, Typeface.BOLD)
                            maxLines = 1
                            ellipsize = TextUtils.TruncateAt.END
                        },
                    )
                    setOnClickListener { if (isEnabled && !active) onSelect(index) }
                }
                addView(
                    tabBtn,
                    LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        if (index > 0) marginStart = dp(context, 3)
                    },
                )
            }
        }
    }

    fun emptyStateCard(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        iconRes: Int,
        message: String,
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ): LinearLayout {
        val c = appearance.colors
        return LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(context, 14), dp(context, 16), dp(context, 14), dp(context, 16))
            background = roundedBg(context, c.bgPrimary, 12f, c.border, 1f)
            addView(
                FrameLayout(context).apply {
                    layoutParams = LinearLayout.LayoutParams(dp(context, 38), dp(context, 38))
                    background = GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(c.bgTertiary)
                    }
                    addView(
                        ImageView(context).apply {
                            setImageResource(iconRes)
                            imageTintList = ColorStateList.valueOf(c.textMuted)
                            layoutParams = FrameLayout.LayoutParams(dp(context, 18), dp(context, 18), Gravity.CENTER)
                        },
                    )
                },
            )
            addView(
                TextView(context).apply {
                    text = message
                    setTextColor(c.textSecondary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    gravity = Gravity.CENTER
                    setPadding(0, dp(context, 8), 0, 0)
                },
            )
            if (!actionLabel.isNullOrBlank() && onAction != null) {
                val btn = primaryButton(
                    context = context,
                    appearance = appearance,
                    label = actionLabel,
                    iconRes = R.drawable.fgaa_open_app,
                    compact = true,
                    onClick = onAction,
                )
                addView(
                    btn.root.apply {
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                        ).apply {
                            topMargin = dp(context, 10)
                        }
                    },
                )
            }
        }
    }
}
