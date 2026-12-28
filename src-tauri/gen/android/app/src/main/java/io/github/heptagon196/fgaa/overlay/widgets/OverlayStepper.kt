package io.github.heptagon196.fgaa.overlay.widgets

import android.content.Context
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
import android.widget.LinearLayout
import android.widget.TextView
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.overlay.OverlayWindowController
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp

/** Handle for a compact MXU `− [num] +` stepper row with inline range validation and freeze support. */
internal class OverlayStepperHandle(
    val root: View,
    val inputView: EditText,
    val fieldKey: String,
    val validate: () -> Boolean,
    val setEnabledState: (Boolean) -> Unit,
    val setFrozen: (Boolean) -> Unit,
    val setNumericValue: (Long) -> Unit,
    val currentValue: () -> Long?,
)

/**
 * Compact numeric stepper widget (`>= 40dp` effective touch targets, IME_ACTION_DONE + NO_EXTRACT_UI,
 * scroll-into-view on focus, and 100% app-locale `contentDescription` — Astra P1 #15, P2 #19, P2 #25).
 */
internal object OverlayStepper {
    fun buildCompactStepperControl(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        fieldKey: String,
        label: String,
        initialValue: Long,
        min: Long,
        max: Long,
        errorView: TextView,
        onValueChanged: (Long) -> Unit,
    ): Pair<LinearLayout, OverlayStepperHandle> {
        val c = appearance.colors
        val s = appearance.strings
        var enabledFlag = true
        var frozenFlag = false
        var programmaticUpdate = false

        val stepperGroup = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = OverlayButtons.roundedBg(context, c.bgSecondary, 10f, c.border, 1f)
            setPadding(dp(context, 2), dp(context, 2), dp(context, 2), dp(context, 2))
        }

        val input = EditText(context).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            setSingleLine()
            setText(initialValue.toString())
            setTextColor(c.textPrimary)
            setHintTextColor(c.textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.MONOSPACE
            gravity = Gravity.CENTER
            background = null
            setPadding(dp(context, 2), dp(context, 4), dp(context, 2), dp(context, 4))
            contentDescription = label
            tag = "stepper:$fieldKey"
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

        fun makeStepBtn(symbol: String, delta: Long): TextView = TextView(context).apply {
            text = symbol
            setTextColor(c.textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(typeface, Typeface.BOLD)
            gravity = Gravity.CENTER
            // 40dp × 40dp touch target for comfortable thumb taps on landscape phones (Astra P2 #19).
            layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
            background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
            isClickable = true
            isFocusable = true
            // App-language accessibility description (never system context.getString — Astra P2 #25).
            contentDescription = if (delta < 0) s.formatDecreaseField(label) else s.formatIncreaseField(label)
            setOnClickListener {
                if (!enabledFlag || frozenFlag) return@setOnClickListener
                val current = input.text.toString().toLongOrNull() ?: initialValue
                val next = (current.coerceIn(min, max) + delta).coerceIn(min, max)
                programmaticUpdate = true
                input.setText(next.toString())
                input.setSelection(input.text.length)
                programmaticUpdate = false
                errorView.visibility = View.GONE
                onValueChanged(next)
            }
        }

        val minusBtn = makeStepBtn("−", -1L)
        val plusBtn = makeStepBtn("+", 1L)

        fun applyInteractiveState() {
            val active = enabledFlag && !frozenFlag
            input.isEnabled = active
            minusBtn.isEnabled = active
            plusBtn.isEnabled = active
            stepperGroup.alpha = if (active) 1f else 0.42f
            if (!enabledFlag) errorView.visibility = View.GONE
        }

        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                if (programmaticUpdate || frozenFlag) return
                val parsed = s?.toString()?.toLongOrNull()
                if (parsed != null && parsed in min..max) {
                    errorView.visibility = View.GONE
                    onValueChanged(parsed)
                }
            }
        })

        stepperGroup.addView(minusBtn)
        stepperGroup.addView(input)
        stepperGroup.addView(plusBtn)

        val handle = OverlayStepperHandle(
            root = stepperGroup,
            inputView = input,
            fieldKey = fieldKey,
            validate = {
                if (!enabledFlag) {
                    errorView.visibility = View.GONE
                    true
                } else {
                    val parsed = input.text.toString().toLongOrNull()
                    if (parsed != null && parsed in min..max) {
                        errorView.visibility = View.GONE
                        onValueChanged(parsed)
                        true
                    } else {
                        errorView.text = appearance.strings.formatInvalidNumber(min, max)
                        errorView.visibility = View.VISIBLE
                        OverlayWindowController.scrollFocusedViewIntoView(errorView)
                        false
                    }
                }
            },
            setEnabledState = { enabled ->
                enabledFlag = enabled
                applyInteractiveState()
            },
            setFrozen = { frozen ->
                frozenFlag = frozen
                applyInteractiveState()
            },
            setNumericValue = { v ->
                val clamped = v.coerceIn(min, max)
                programmaticUpdate = true
                input.setText(clamped.toString())
                programmaticUpdate = false
                errorView.visibility = View.GONE
                onValueChanged(clamped)
            },
            currentValue = { input.text.toString().toLongOrNull() },
        )
        return stepperGroup to handle
    }

    /** Compact single-line Label + `− [num] +` stepper row (`minHeight 42dp`). */
    fun compactStepperRow(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        fieldKey: String,
        label: String,
        initialValue: Long,
        min: Long,
        max: Long,
        compactDensity: Boolean = false,
        onValueChanged: (Long) -> Unit,
    ): OverlayStepperHandle {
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
        val (stepperGroup, innerHandle) = buildCompactStepperControl(
            context, appearance, fieldKey, label, initialValue, min, max, errorView, onValueChanged,
        )
        val labelView = TextView(context).apply {
            text = label
            setTextColor(c.textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(context, 8)
            }
        }
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(context, if (compactDensity) 40 else 44)
            addView(labelView)
            addView(stepperGroup)
        }
        wrapper.addView(row)
        wrapper.addView(errorView)

        return OverlayStepperHandle(
            root = wrapper,
            inputView = innerHandle.inputView,
            fieldKey = fieldKey,
            validate = innerHandle.validate,
            setEnabledState = { enabled ->
                innerHandle.setEnabledState(enabled)
                labelView.alpha = if (enabled) 1f else 0.55f
            },
            setFrozen = innerHandle.setFrozen,
            setNumericValue = innerHandle.setNumericValue,
            currentValue = innerHandle.currentValue,
        )
    }
}
