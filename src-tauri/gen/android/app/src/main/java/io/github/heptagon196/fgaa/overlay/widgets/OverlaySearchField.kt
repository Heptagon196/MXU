package io.github.heptagon196.fgaa.overlay.widgets

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.R
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchLayout
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp

/** Handle for the debounced overlay sidebar search field (Astra P1 #15, P2 #19, P2 #24, P2 #25). */
internal class OverlaySearchFieldHandle(
    val root: LinearLayout,
    val input: EditText,
    private val applyFrozen: (Boolean) -> Unit,
    private val cancelPendingDebounce: () -> Unit,
) {
    fun setFrozen(frozen: Boolean) = applyFrozen(frozen)
    fun detach() = cancelPendingDebounce()
}

internal object OverlaySearchField {
    fun create(
        context: Context,
        appearance: OverlayAppearanceSnapshot,
        placeholder: String,
        initialQuery: String = "",
        debounceMs: Long = OverlayWorkbenchLayout.SEARCH_DEBOUNCE_MS,
        onQueryChanged: (String) -> Unit,
    ): OverlaySearchFieldHandle {
        val c = appearance.colors
        val s = appearance.strings
        val handler = Handler(Looper.getMainLooper())
        var pendingRunnable: Runnable? = null
        var frozen = false

        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = OverlayButtons.roundedBg(context, c.bgSecondary, 10f, c.border, 1f)
            setPadding(dp(context, 10), 0, dp(context, 2), 0)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        val input = EditText(context).apply {
            hint = placeholder
            if (initialQuery.isNotEmpty()) {
                setText(initialQuery)
                setSelection(initialQuery.length)
            }
            setTextColor(c.textPrimary)
            setHintTextColor(c.textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setSingleLine()
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            background = null
            tag = "overlay_search_input"
            minimumHeight = dp(context, 40)
            setPadding(0, dp(context, 6), dp(context, 4), dp(context, 6))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnEditorActionListener { v, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_DONE || actionId == EditorInfo.IME_ACTION_SEARCH) {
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

        // Clear search button with >= 40dp touch target and proper localized `clearSearch` description (Astra P2 #19 & #25).
        val clearBtn = ImageButton(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(context, 40), dp(context, 40))
            setImageResource(R.drawable.fgaa_close)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(context, 12), dp(context, 12), dp(context, 12), dp(context, 12))
            imageTintList = ColorStateList.valueOf(c.textMuted)
            background = OverlayButtons.statefulRoundedBg(context, Color.TRANSPARENT, c.bgHover, 8f)
            contentDescription = s.clearSearch
            visibility = if (initialQuery.isNotEmpty()) View.VISIBLE else View.GONE
            setOnClickListener {
                if (!frozen) {
                    pendingRunnable?.let { handler.removeCallbacks(it) }
                    pendingRunnable = null
                    input.setText("")
                    onQueryChanged("")
                }
            }
        }

        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                val q = s?.toString().orEmpty()
                clearBtn.visibility = if (q.isNotEmpty()) View.VISIBLE else View.GONE
                pendingRunnable?.let { handler.removeCallbacks(it) }
                if (q.isEmpty() || debounceMs <= 0L) {
                    pendingRunnable = null
                    onQueryChanged(q)
                } else {
                    val task = Runnable {
                        pendingRunnable = null
                        onQueryChanged(q)
                    }
                    pendingRunnable = task
                    handler.postDelayed(task, debounceMs)
                }
            }
        })

        row.addView(input)
        row.addView(clearBtn)

        return OverlaySearchFieldHandle(
            root = row,
            input = input,
            applyFrozen = { isFrozen ->
                frozen = isFrozen
                input.isEnabled = !isFrozen
                clearBtn.isEnabled = !isFrozen
                row.alpha = if (isFrozen) 0.55f else 1f
            },
            cancelPendingDebounce = {
                pendingRunnable?.let { handler.removeCallbacks(it) }
                pendingRunnable = null
            },
        )
    }
}
