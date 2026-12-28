package io.github.heptagon196.fgaa.overlay.widgets

import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp

/** Handle for a custom MXU rounded toggle row so external controls (Reset Limits / Submitting freeze) can sync state. */
internal class OverlayToggleHandle(
    val root: View,
    private val applyChecked: (Boolean) -> Unit,
    private val applyFrozen: (Boolean) -> Unit,
) {
    fun setChecked(checked: Boolean) = applyChecked(checked)
    fun setFrozen(frozen: Boolean) = applyFrozen(frozen)
}

/** Compact MXU rounded toggle switches and paired toggle+stepper rows (Astra P2 #18, #19, #22). */
internal object OverlayToggle {
    fun buildCompactSwitch(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        initialChecked: Boolean,
        onToggle: (Boolean) -> Unit,
    ): Pair<FrameLayout, (Boolean) -> Unit> {
        val c = appearance.colors
        var checked = initialChecked
        val thumb = View(context).apply {
            layoutParams = FrameLayout.LayoutParams(dp(context, 16), dp(context, 16), Gravity.CENTER_VERTICAL)
        }
        val track = FrameLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(context, 38), dp(context, 22))
            setPadding(dp(context, 3), dp(context, 3), dp(context, 3), dp(context, 3))
            addView(thumb)
        }

        fun renderTrack() {
            track.background = OverlayButtons.roundedBg(
                context = context,
                fillColor = if (checked) c.accent else c.bgHover,
                radiusDp = 999f,
                strokeColor = if (checked) c.accent else c.border,
                strokeDp = 1f,
            )
            thumb.background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(if (checked) c.onAccent else c.bgSecondary)
            }
            val lp = thumb.layoutParams as FrameLayout.LayoutParams
            lp.gravity = Gravity.CENTER_VERTICAL or (if (checked) Gravity.END else Gravity.START)
            thumb.layoutParams = lp
        }
        renderTrack()

        val setCheckedFn: (Boolean) -> Unit = { next ->
            if (checked != next) {
                checked = next
                renderTrack()
            }
        }
        track.setOnClickListener {
            if (!track.isEnabled) return@setOnClickListener
            checked = !checked
            renderTrack()
            onToggle(checked)
        }
        return track to setCheckedFn
    }

    /** Compact single-line toggle row (`minHeight >= 40dp`). */
    fun compactToggleRow(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        label: String,
        initialChecked: Boolean,
        compactDensity: Boolean = false,
        onChanged: (Boolean) -> Unit,
    ): OverlayToggleHandle {
        val c = appearance.colors
        var checked = initialChecked
        var frozen = false
        val (track, renderChecked) = buildCompactSwitch(context, appearance, initialChecked) { next ->
            checked = next
            onChanged(next)
        }
        track.isClickable = false
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(context, if (compactDensity) 38 else 42)
            val padV = dp(context, if (compactDensity) 2 else 3)
            setPadding(0, padV, 0, padV)
            isClickable = true
            isFocusable = true
            contentDescription = label
            addView(
                TextView(context).apply {
                    text = label
                    setTextColor(c.textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginEnd = dp(context, 10)
                    }
                },
            )
            addView(track)
            setOnClickListener {
                if (!isEnabled || frozen) return@setOnClickListener
                checked = !checked
                renderChecked(checked)
                onChanged(checked)
            }
        }
        return OverlayToggleHandle(
            root = row,
            applyChecked = { next ->
                checked = next
                renderChecked(next)
            },
            applyFrozen = { isFrozen ->
                frozen = isFrozen
                row.isEnabled = !isFrozen
                row.alpha = if (isFrozen) 0.55f else 1f
            },
        )
    }

    /**
     * Ultra-compact single-line paired `[Switch + Label]` + `[− num +]` row for Battle/FP limits.
     * Fits cleanly in one horizontal line on landscape screens while keeping `>= 40dp` hit heights.
     */
    fun compactToggleStepperRow(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        numFieldKey: String,
        label: String,
        initialChecked: Boolean,
        initialValue: Long,
        min: Long,
        max: Long,
        compactDensity: Boolean = false,
        onCheckedChanged: (Boolean) -> Unit,
        onValueChanged: (Long) -> Unit,
    ): Pair<OverlayToggleHandle, OverlayStepperHandle> {
        val c = appearance.colors
        val wrapper = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            val padV = dp(context, if (compactDensity) 1 else 3)
            setPadding(0, padV, 0, padV)
        }
        val errorView = TextView(context).apply {
            setTextColor(c.error)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            setPadding(dp(context, 2), dp(context, 2), 0, 0)
            visibility = View.GONE
        }

        var checked = initialChecked
        var frozen = false
        val (track, renderChecked) = buildCompactSwitch(context, appearance, initialChecked) { next ->
            checked = next
            onCheckedChanged(next)
        }
        track.isClickable = false

        val leftToggleTouchArea = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(context, 40)
            isClickable = true
            isFocusable = true
            contentDescription = label
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(context, 8)
            }
            addView(
                track,
                LinearLayout.LayoutParams(dp(context, 38), dp(context, 22)).apply {
                    marginEnd = dp(context, 8)
                },
            )
            addView(
                TextView(context).apply {
                    text = label
                    setTextColor(c.textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                },
            )
            setOnClickListener {
                if (!isEnabled || frozen) return@setOnClickListener
                checked = !checked
                renderChecked(checked)
                onCheckedChanged(checked)
            }
        }

        val (stepperGroup, stepperHandle) = OverlayStepper.buildCompactStepperControl(
            context, appearance, numFieldKey, label, initialValue, min, max, errorView, onValueChanged,
        )

        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(context, if (compactDensity) 40 else 44)
            addView(leftToggleTouchArea)
            addView(stepperGroup)
        }
        wrapper.addView(row)
        wrapper.addView(errorView)

        val toggleHandle = OverlayToggleHandle(
            root = wrapper,
            applyChecked = { next ->
                checked = next
                renderChecked(next)
            },
            applyFrozen = { isFrozen ->
                frozen = isFrozen
                leftToggleTouchArea.isEnabled = !isFrozen
                leftToggleTouchArea.alpha = if (isFrozen) 0.55f else 1f
            },
        )
        return toggleHandle to stepperHandle
    }
}
