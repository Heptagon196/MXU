package io.github.heptagon196.fgaa.overlay

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import io.github.heptagon196.fgaa.CurrentPageLauncher
import io.github.heptagon196.fgaa.OverlayAppearanceSnapshot
import io.github.heptagon196.fgaa.OverlayColorMath
import io.github.heptagon196.fgaa.OverlayDetectionOrigin
import io.github.heptagon196.fgaa.OverlayDialogKit
import io.github.heptagon196.fgaa.OverlayDialogKit.optNonBlankString
import io.github.heptagon196.fgaa.OverlayDialogKit.optStringList
import io.github.heptagon196.fgaa.OverlayHost
import io.github.heptagon196.fgaa.OverlayRunOutcome
import io.github.heptagon196.fgaa.R
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dp
import io.github.heptagon196.fgaa.overlay.widgets.OverlayButtons.dpF
import io.github.heptagon196.fgaa.overlay.widgets.OverlayErrorBanner
import io.github.heptagon196.fgaa.overlay.widgets.OverlayFlowLayout
import io.github.heptagon196.fgaa.overlay.widgets.OverlayPrimaryButtonHandle
import io.github.heptagon196.fgaa.overlay.widgets.OverlaySearchField
import io.github.heptagon196.fgaa.overlay.widgets.OverlaySearchFieldHandle
import io.github.heptagon196.fgaa.overlay.widgets.OverlayTabSpec
import io.github.heptagon196.fgaa.overlay.widgets.OverlayToggleHandle
import java.util.Locale
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

internal data class OverlaySidebarItem(
    val stableId: Long,
    val id: String,
    val title: String,
    val subtitle: String?,
    val badgeText: String?,
    val secondaryBadge: String?,
    val warningBadge: Boolean,
    val selected: Boolean,
    val presetIndex: Int = -1,
)

/** Recycled diffed `ListAdapter` with stable IDs for fast large-library scrolling (Astra P2 #24). */
internal class OverlaySidebarAdapter(
    private var appearance: OverlayAppearanceSnapshot,
    private var compactDensity: Boolean,
    private val isFrozen: () -> Boolean,
    private val onItemClick: (OverlaySidebarItem) -> Unit,
) : ListAdapter<OverlaySidebarItem, OverlaySidebarAdapter.ItemViewHolder>(DIFF) {

    init {
        setHasStableIds(true)
    }

    fun updateStyle(nextAppearance: OverlayAppearanceSnapshot, nextCompact: Boolean) {
        appearance = nextAppearance
        compactDensity = nextCompact
        notifyDataSetChanged()
    }

    override fun getItemId(position: Int): Long = getItem(position).stableId

    class ItemViewHolder(
        val root: LinearLayout,
        val titleView: TextView,
        val badgeSlot: LinearLayout,
        val subtitleView: TextView,
    ) : RecyclerView.ViewHolder(root)

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ItemViewHolder {
        val ctx = parent.context
        val root = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            isClickable = true
            isFocusable = true
            layoutParams = RecyclerView.LayoutParams(
                RecyclerView.LayoutParams.MATCH_PARENT,
                RecyclerView.LayoutParams.WRAP_CONTENT,
            )
        }
        val titleRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleView = TextView(ctx).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setTypeface(typeface, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val badgeSlot = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        titleRow.addView(titleView)
        titleRow.addView(badgeSlot)

        val subtitleView = TextView(ctx).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(ctx, 2), 0, 0)
        }
        root.addView(titleRow)
        root.addView(subtitleView)
        return ItemViewHolder(root, titleView, badgeSlot, subtitleView)
    }

    override fun onBindViewHolder(holder: ItemViewHolder, position: Int) {
        val item = getItem(position)
        val ctx = holder.root.context
        val c = appearance.colors
        val fill = if (item.selected) c.accentLight else c.bgSecondary
        val stroke = if (item.selected) c.accent else c.border
        val strokeWidth = if (item.selected) 1.5f else 1f
        val padV = dp(ctx, if (compactDensity) 6 else 8)
        holder.root.apply {
            setPadding(dp(ctx, 10), padV, dp(ctx, 10), padV)
            minimumHeight = dp(ctx, 40)
            background = OverlayButtons.statefulRoundedBg(ctx, fill, c.bgHover, 11f, stroke, strokeWidth)
            isSelected = item.selected
            alpha = if (isFrozen()) 0.55f else 1f
            contentDescription = if (item.subtitle.isNullOrBlank()) item.title else "${item.title}, ${item.subtitle}"
            (layoutParams as? RecyclerView.LayoutParams)?.let { lp ->
                lp.topMargin = if (position == 0) 0 else dp(ctx, if (compactDensity) 4 else 5)
                layoutParams = lp
            }
            setOnClickListener {
                if (!isFrozen()) onItemClick(item)
            }
        }
        holder.titleView.text = item.title
        holder.titleView.setTextColor(if (item.selected) c.accentText else c.textPrimary)

        holder.badgeSlot.removeAllViews()
        if (!item.badgeText.isNullOrBlank()) {
            holder.badgeSlot.addView(
                OverlayButtons.badgePill(ctx, appearance, item.badgeText, accented = item.selected).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ).apply { marginStart = dp(ctx, 5) }
                },
            )
        }
        if (!item.secondaryBadge.isNullOrBlank()) {
            holder.badgeSlot.addView(
                OverlayButtons.badgePill(
                    ctx,
                    appearance,
                    item.secondaryBadge,
                    accented = false,
                    warning = item.warningBadge,
                ).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ).apply { marginStart = dp(ctx, 4) }
                },
            )
        }

        if (!item.subtitle.isNullOrBlank()) {
            holder.subtitleView.text = item.subtitle
            holder.subtitleView.setTextColor(c.textSecondary)
            holder.subtitleView.visibility = View.VISIBLE
        } else {
            holder.subtitleView.visibility = View.GONE
        }
    }

    companion object {
        private val DIFF = object : DiffUtil.ItemCallback<OverlaySidebarItem>() {
            override fun areItemsTheSame(oldItem: OverlaySidebarItem, newItem: OverlaySidebarItem): Boolean =
                oldItem.stableId == newItem.stableId

            override fun areContentsTheSame(oldItem: OverlaySidebarItem, newItem: OverlaySidebarItem): Boolean =
                oldItem == newItem
        }
    }
}

/** Input data snapshot bound into [OverlayWorkbenchRenderer]. */
internal data class OverlayWorkbenchRenderModel(
    val canDetect: Boolean,
    val revision: Long,
    val resolvedServer: String,
    val battleConfigs: List<JSONObject>,
    val utilityTemplates: List<JSONObject>,
    val templateById: Map<String, JSONObject>,
    val presetsArray: JSONArray,
    val lastBattleConfigId: String?,
    val lastPresetId: String?,
    val lastOutcome: OverlayRunOutcome?,
)

/** Callbacks emitted from the Workbench UI to [io.github.heptagon196.fgaa.OverlayLauncher]. */
internal interface OverlayWorkbenchCallbacks {
    fun onTabSelected(tabIndex: Int)
    fun onRescanRequested()
    fun onOpenAppRequested()
    fun onCloseRequested(reason: String)
    fun onDismissOutcome(runId: String)
    fun onLaunchCurrentPage(template: JSONObject, serializedValues: String, persistedMap: Map<String, Any>)
    fun onLaunchPreset(presetId: String)
}

/**
 * Modular Landscape 2-Column Split-Pane Workbench renderer (with portrait fallback).
 *
 * Implements:
 * - True `WindowInsets` (IME/systemBars/cutout) + rotation dynamic sizing (P1 #15)
 * - Adaptive compact density when available height `< 400dp` (P2 #18)
 * - `RecyclerView` + `ListAdapter` + stable IDs + 100ms debounced search (P2 #24)
 * - `>= 40–44dp` touch targets across all buttons/steppers/chips (P2 #19)
 * - Dynamic Start CTA label (`开始 · 10 局`, P2 #18)
 * - Explicit empty/unsupported Battle state with NO silent FP fallback (P1 #11)
 * - Always-visible server badges + preset foreground-mismatch guard (P1 #12)
 * - Inline launch-error banner keeping draft intact (P2 #21)
 * - Complete UI freeze during `Submitting` (P2 #22)
 * - Live theme/locale rebind preserving unsaved draft, scroll, and focus (P2 #25)
 */
internal class OverlayWorkbenchRenderer(
    private val host: OverlayHost,
    private var appearance: OverlayAppearanceSnapshot,
    private val state: OverlayWorkbenchState,
    private val model: OverlayWorkbenchRenderModel,
    private val callbacks: OverlayWorkbenchCallbacks,
) {
    companion object {
        private const val QUICK_SEARCH_THRESHOLD = 5
    }

    private val context: Context = host.context
    val dialog: OverlayDialog = OverlayDialog(context, host.windowType)

    private var dimensions: OverlayWorkbenchDimensions = run {
        val m = host.dimensions()
        OverlayWorkbenchLayout.compute(m.widthPixels, m.heightPixels, m.density)
    }
    private var lastInsets: OverlayWindowInsets = OverlayWindowInsets()
    private var frozen: Boolean = false
    private var activeOptionsController: InlineOptionsController? = null
    private var searchHandle: OverlaySearchFieldHandle? = null
    private var startButtonHandle: OverlayPrimaryButtonHandle? = null
    private var resetButtonView: View? = null
    private var openAppButton: ImageButton? = null
    private var closeButton: ImageButton? = null
    private var rescanButton: ImageButton? = null
    private var presetMismatchToggle: OverlayToggleHandle? = null
    private var cardRootView: View? = null
    private var leftPaneView: LinearLayout? = null
    private var portraitSelectorBox: MaxHeightLinearLayout? = null
    private var rightScrollView: ScrollView? = null
    private var sidebarRecycler: RecyclerView? = null
    private var sidebarAdapter: OverlaySidebarAdapter? = null
    private var tabsSlot: LinearLayout? = null
    private var statusSlot: LinearLayout? = null
    private var leftHeaderSlot: LinearLayout? = null
    private var leftFooterSlot: LinearLayout? = null
    private var rightHeaderContent: LinearLayout? = null
    private var rightBodyContainer: LinearLayout? = null
    private var rightActionLeftSlot: LinearLayout? = null
    private var rightActionRightSlot: LinearLayout? = null

    init {
        dialog.setOnCancelListener {
            if (!frozen) {
                android.util.Log.i("FGAA", "OverlayDialog cancelled by userBackKey")
                callbacks.onCloseRequested("userBackKey")
            }
        }
        buildAndAttachContent()
        dialog.registerConfigurationObserver {
            // Re-layout cleanly on orientation / font-scale / density changes preserving draft & focus (P1 #15).
            val m = host.dimensions()
            handleGeometryChange(m.widthPixels, m.heightPixels, lastInsets)
        }
    }

    fun show() {
        dialog.show()
    }

    fun dismissQuietly() {
        searchHandle?.detach()
        runCatching { dialog.setOnDismissListener(null) }
        runCatching { dialog.dismiss() }
    }

    /** Freezes or unfreezes EVERY interactive control in the workbench (Astra P2 #22). */
    fun setSubmittingFrozen(isFrozen: Boolean) {
        frozen = isFrozen
        dialog.setCancelable(!isFrozen)
        dialog.backdropDismissAllowed = !isFrozen
        openAppButton?.let { OverlayButtons.setButtonEnabled(it, !isFrozen) }
        closeButton?.let { OverlayButtons.setButtonEnabled(it, !isFrozen) }
        rescanButton?.let { OverlayButtons.setButtonEnabled(it, !isFrozen) }
        searchHandle?.setFrozen(isFrozen)
        activeOptionsController?.setFrozen(isFrozen)
        presetMismatchToggle?.setFrozen(isFrozen)
        renderTabs()
        sidebarAdapter?.notifyDataSetChanged()
        renderUtilityFooterStrip()
        updateActionButtonsState()
    }

    /** Refreshes the Start CTA enabled state (e.g. after a timed-out detection finishes cancelling). */
    fun refreshSubmissionReadiness() {
        updateActionButtonsState()
    }

    /** Displays an inline error banner inside the right pane without dismissing or losing user edits (P2 #21). */
    fun showInlineError(message: String) {
        state.inlineErrorBanner = message
        renderRightPane(preserveScroll = false)
    }

    /** Live-rebinds theme colors & locale strings while preserving draft, scroll, and focus (Astra P2 #25). */
    fun rebindAppearance(nextAppearance: OverlayAppearanceSnapshot) {
        if (appearance == nextAppearance) return
        val focusedTag = dialog.currentFocus?.tag
        val rightScrollY = rightScrollView?.scrollY ?: 0
        appearance = nextAppearance
        buildAndAttachContent()
        rightScrollView?.post {
            rightScrollView?.scrollTo(0, rightScrollY)
            if (focusedTag != null) {
                val target = activeOptionsController?.findFocusView(focusedTag)
                    ?: searchHandle?.input?.takeIf { it.tag == focusedTag }
                target?.requestFocus()
            }
        }
    }

    private fun handleGeometryChange(windowW: Int, windowH: Int, insets: OverlayWindowInsets) {
        lastInsets = insets
        val density = context.resources.displayMetrics.density
        val nextDims = OverlayWorkbenchLayout.compute(windowW, windowH, density, insets)
        val orientationOrDensityChanged =
            nextDims.isLandscape != dimensions.isLandscape ||
                nextDims.compactDensity != dimensions.compactDensity
        dimensions = nextDims
        if (orientationOrDensityChanged) {
            val focusedTag = dialog.currentFocus?.tag
            val rightScrollY = rightScrollView?.scrollY ?: 0
            buildAndAttachContent()
            rightScrollView?.post {
                rightScrollView?.scrollTo(0, rightScrollY)
                if (focusedTag != null) {
                    val target = activeOptionsController?.findFocusView(focusedTag)
                        ?: searchHandle?.input?.takeIf { it.tag == focusedTag }
                    target?.requestFocus()
                }
            }
            return
        }
        // Smooth in-place resize when IME opens/closes or bars animate without losing focus or keyboard!
        cardRootView?.let { card ->
            val lp = card.layoutParams as? FrameLayout.LayoutParams
            if (lp != null) {
                lp.width = nextDims.cardWidthPx
                lp.height = if (nextDims.isLandscape) nextDims.cardHeightPx else FrameLayout.LayoutParams.WRAP_CONTENT
                card.layoutParams = lp
            }
            if (card is MaxHeightLinearLayout) {
                card.maxHeightPx = nextDims.cardHeightPx
                card.requestLayout()
            }
        }
        leftPaneView?.let { left ->
            val lp = left.layoutParams as? LinearLayout.LayoutParams
            if (lp != null && nextDims.isLandscape) {
                lp.width = nextDims.leftPaneWidthPx
                left.layoutParams = lp
            }
        }
        portraitSelectorBox?.let { box ->
            box.maxHeightPx = (nextDims.cardHeightPx * 0.30f).roundToInt().coerceIn(dp(context, 96), dp(context, 180))
            box.requestLayout()
        }
    }

    private fun buildAndAttachContent() {
        searchHandle?.detach()
        searchHandle = null
        val c = appearance.colors
        val s = appearance.strings
        val compact = dimensions.compactDensity

        val openBtn = OverlayButtons.iconButton(context, appearance, R.drawable.fgaa_open_app, s.openApp) {
            if (!frozen) callbacks.onOpenAppRequested()
        }
        val closeBtn = OverlayButtons.iconButton(context, appearance, R.drawable.fgaa_close, s.close) {
            if (!frozen) {
                android.util.Log.i("FGAA", "OverlayDialog dismissed by userCloseButton")
                callbacks.onCloseRequested("userCloseButton")
            }
        }
        openAppButton = openBtn
        closeButton = closeBtn

        val tSlot = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        val stSlot = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
        }
        val lhSlot = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        val lfSlot = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        val adapter = OverlaySidebarAdapter(
            appearance = appearance,
            compactDensity = compact,
            isFrozen = { frozen },
            onItemClick = { item -> handleSidebarItemClick(item) },
        )
        val recycler = RecyclerView(context).apply {
            layoutManager = LinearLayoutManager(context)
            this.adapter = adapter
            itemAnimator = null
            overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
            setPadding(dp(context, 8), dp(context, 4), dp(context, 8), dp(context, 6))
            clipToPadding = false
        }

        val rhContent = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(context, 6)
            }
        }
        val rbContainer = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            val padH = dp(context, if (compact) 11 else 14)
            val padV = dp(context, if (compact) 7 else 10)
            setPadding(padH, padV, padH, padV)
        }
        val rScroll = ScrollView(context).apply {
            isFillViewport = false
            overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
            addView(
                rbContainer,
                FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.WRAP_CONTENT,
                ),
            )
        }
        val raLeft = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL or Gravity.START
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val raRight = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL or Gravity.END
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        tabsSlot = tSlot
        statusSlot = stSlot
        leftHeaderSlot = lhSlot
        leftFooterSlot = lfSlot
        sidebarAdapter = adapter
        sidebarRecycler = recycler
        rightHeaderContent = rhContent
        rightBodyContainer = rbContainer
        rightScrollView = rScroll
        rightActionLeftSlot = raLeft
        rightActionRightSlot = raRight
        leftPaneView = null
        portraitSelectorBox = null

        val card: View
        val cardHeightLayout: Int

        if (dimensions.isLandscape) {
            val splitCard = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                background = OverlayButtons.roundedBg(context, c.bgSecondary, 16f, c.border, 1f)
                elevation = dpF(context, 14f)
                clipToOutline = true
            }

            val leftPane = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(c.bgPrimary)
            }
            val padH = dp(context, 8)
            val padTop = dp(context, if (compact) 6 else 8)
            val padBot = dp(context, if (compact) 4 else 6)
            tSlot.setPadding(padH, padTop, padH, padBot)
            stSlot.setPadding(padH, 0, padH, padBot)
            lhSlot.setPadding(padH, dp(context, 4), padH, 0)
            lfSlot.setPadding(padH, dp(context, 4), padH, dp(context, 6))

            leftPane.addView(tSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            leftPane.addView(stSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            leftPane.addView(OverlayButtons.dividerView(context, c.border))
            leftPane.addView(lhSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            leftPane.addView(recycler, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            leftPane.addView(lfSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            leftPaneView = leftPane

            val rightPane = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(c.bgSecondary)
            }
            val rightTopBar = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(context, if (compact) 42 else 46)
                setPadding(dp(context, if (compact) 11 else 14), dp(context, 3), dp(context, 6), dp(context, 3))
                addView(rhContent)
                addView(openBtn)
                addView(closeBtn)
            }
            rightPane.addView(rightTopBar, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            rightPane.addView(OverlayButtons.dividerView(context, c.border))
            rightPane.addView(rScroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            rightPane.addView(OverlayButtons.dividerView(context, c.border))
            val rightBottomBar = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(context, if (compact) 48 else 52)
                setPadding(dp(context, if (compact) 11 else 14), dp(context, 4), dp(context, if (compact) 11 else 14), dp(context, 5))
                setBackgroundColor(c.bgTertiary)
                addView(raLeft)
                addView(raRight)
            }
            rightPane.addView(rightBottomBar, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))

            splitCard.addView(leftPane, LinearLayout.LayoutParams(dimensions.leftPaneWidthPx, LinearLayout.LayoutParams.MATCH_PARENT))
            splitCard.addView(OverlayButtons.verticalDividerView(context, c.border))
            splitCard.addView(rightPane, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f))

            card = splitCard
            cardHeightLayout = dimensions.cardHeightPx
        } else {
            val portraitCard = MaxHeightLinearLayout(context, dimensions.cardHeightPx).apply {
                background = OverlayButtons.roundedBg(context, c.bgSecondary, 16f, c.border, 1f)
                elevation = dpF(context, 14f)
                clipToOutline = true
            }
            val topBar = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(context, 48)
                setPadding(dp(context, 10), dp(context, 4), dp(context, 6), dp(context, 4))
                addView(
                    tSlot,
                    LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        marginEnd = dp(context, 4)
                    },
                )
                addView(openBtn)
                addView(closeBtn)
            }
            stSlot.setPadding(dp(context, 10), 0, dp(context, 10), dp(context, 6))
            lhSlot.setPadding(dp(context, 8), dp(context, 4), dp(context, 8), 0)
            lfSlot.setPadding(dp(context, 8), dp(context, 4), dp(context, 8), dp(context, 6))

            portraitCard.addView(topBar, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            portraitCard.addView(stSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            portraitCard.addView(OverlayButtons.dividerView(context, c.border))

            val selectorMaxH = (dimensions.cardHeightPx * 0.30f).roundToInt().coerceIn(dp(context, 96), dp(context, 180))
            val selectorBox = MaxHeightLinearLayout(context, selectorMaxH).apply {
                setBackgroundColor(c.bgPrimary)
                addView(lhSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
                addView(recycler, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
                addView(lfSlot, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            }
            portraitSelectorBox = selectorBox
            portraitCard.addView(selectorBox, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            portraitCard.addView(OverlayButtons.dividerView(context, c.border))

            val detailHeader = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(context, 14), dp(context, 7), dp(context, 14), dp(context, 2))
                addView(rhContent)
            }
            portraitCard.addView(detailHeader, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
            portraitCard.addView(rScroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            portraitCard.addView(OverlayButtons.dividerView(context, c.border))
            val bottomBar = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(context, 52)
                setPadding(dp(context, 14), dp(context, 5), dp(context, 14), dp(context, 6))
                setBackgroundColor(c.bgTertiary)
                addView(raLeft)
                addView(raRight)
            }
            portraitCard.addView(bottomBar, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))

            card = portraitCard
            cardHeightLayout = FrameLayout.LayoutParams.WRAP_CONTENT
        }

        cardRootView = card
        OverlayWindowController.attachBackdropContent(
            dialog = dialog,
            context = context,
            card = card,
            cardWidthPx = dimensions.cardWidthPx,
            cardHeightPx = cardHeightLayout,
            onBackdropDismiss = { if (!frozen) callbacks.onCloseRequested("userBackdrop") },
            onWindowGeometryChanged = { w, h, insets -> handleGeometryChange(w, h, insets) },
        )

        renderTabs()
        renderStatusStrip()
        renderLeftPane()
        renderRightPane(preserveScroll = false)
        if (frozen) {
            setSubmittingFrozen(true)
        }
    }

    private fun handleSidebarItemClick(item: OverlaySidebarItem) {
        if (frozen) return
        state.inlineErrorBanner = null
        if (state.activeTab == 0) {
            if (state.selectedTemplateId != item.id) {
                state.selectedTemplateId = item.id
                state.sqConfirmed = false
                submitSidebarItems()
                renderUtilityFooterStrip()
                renderRightPane(preserveScroll = false)
            }
        } else {
            if (state.selectedPresetIndex != item.presetIndex) {
                state.selectedPresetIndex = item.presetIndex
                submitSidebarItems()
                renderRightPane(preserveScroll = false)
            }
        }
    }

    private fun renderTabs() {
        val slot = tabsSlot ?: return
        val s = appearance.strings
        slot.removeAllViews()
        slot.addView(
            OverlayButtons.segmentedTabs(
                context = context,
                appearance = appearance,
                tabs = listOf(
                    OverlayTabSpec(s.currentPageTab, R.drawable.fgaa_sparkles),
                    OverlayTabSpec(s.presetsTab, R.drawable.fgaa_list, countBadge = model.presetsArray.length()),
                ),
                activeIndex = state.activeTab,
                enabled = !frozen,
            ) { next ->
                if (!frozen && state.activeTab != next) {
                    state.activeTab = next
                    state.inlineErrorBanner = null
                    callbacks.onTabSelected(next)
                    renderTabs()
                    renderLeftPane()
                    renderRightPane(preserveScroll = false)
                }
            },
        )
    }

    private fun renderStatusStrip() {
        val slot = statusSlot ?: return
        val c = appearance.colors
        val s = appearance.strings
        slot.removeAllViews()
        rescanButton = null

        val outcome = model.lastOutcome
        val showAbnormalNotice = state.shouldShowAbnormalOutcome(outcome)
        val origin = state.detectionOrigin
        val showDetectedStrip = model.canDetect || origin != OverlayDetectionOrigin.NONE

        if (!showAbnormalNotice && !showDetectedStrip) {
            slot.visibility = View.GONE
            return
        }
        slot.visibility = View.VISIBLE

        if (showDetectedStrip) {
            val isExplicit = origin == OverlayDetectionOrigin.EXPLICIT_MODE && !state.detectedMode.isNullOrBlank()
            val isFallback = origin == OverlayDetectionOrigin.FALLBACK_BATTLE
            val isUnsupported = origin == OverlayDetectionOrigin.UNSUPPORTED_MODE

            val fill = when {
                isExplicit -> c.successSoft
                isUnsupported -> c.warningSoft
                else -> c.bgSecondary
            }
            val stroke = when {
                isExplicit -> OverlayColorMath.withAlpha(c.success, 95)
                isUnsupported -> OverlayColorMath.withAlpha(c.warning, 120)
                else -> c.border
            }
            val dotColor = when {
                isExplicit -> c.success
                isFallback -> c.accentText
                isUnsupported -> c.warning
                else -> null
            }
            val statusText = when {
                isExplicit -> "${s.detectedPrefix}: ${s.modeDisplayName(state.detectedMode!!)}"
                isFallback -> s.detectedFallback
                isUnsupported -> "${s.unsupportedMode}: ${s.modeDisplayName(state.unsupportedMode ?: state.detectedMode.orEmpty())}"
                else -> s.currentPageTab
            }

            val strip = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(context, 40)
                setPadding(dp(context, 8), dp(context, 2), dp(context, 2), dp(context, 2))
                background = OverlayButtons.roundedBg(context, fill, 8f, stroke, 1f)
            }
            if (dotColor != null) {
                strip.addView(
                    View(context).apply {
                        layoutParams = LinearLayout.LayoutParams(dp(context, 6), dp(context, 6)).apply {
                            marginEnd = dp(context, 6)
                        }
                        background = GradientDrawable().apply {
                            shape = GradientDrawable.OVAL
                            setColor(dotColor)
                        }
                    },
                )
            }
            strip.addView(
                TextView(context).apply {
                    text = statusText
                    setTextColor(if (isExplicit || isUnsupported) c.textPrimary else c.textSecondary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                    setTypeface(typeface, if (isExplicit || isUnsupported) Typeface.BOLD else Typeface.NORMAL)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                },
            )
            if (model.canDetect) {
                // >= 40dp touch target for Re-scan button (Astra P2 #19).
                val btn = OverlayButtons.iconButton(
                    context = context,
                    appearance = appearance,
                    iconRes = R.drawable.fgaa_refresh,
                    description = s.rescanPage,
                    sizeDp = 40,
                    iconPaddingDp = 11,
                ) {
                    if (!frozen) callbacks.onRescanRequested()
                }
                OverlayButtons.setButtonEnabled(btn, !frozen)
                rescanButton = btn
                strip.addView(btn)
            }
            slot.addView(strip)
        }

        if (showAbnormalNotice && outcome != null) {
            val localized = s.localizeStopReason(outcome.reason, outcome.detailMessage)
            slot.addView(
                OverlayErrorBanner.abnormalStopBanner(
                    context = context,
                    appearance = appearance,
                    localizedReason = localized,
                    topMarginDp = if (showDetectedStrip) 5 else 0,
                ) {
                    if (!frozen) {
                        callbacks.onDismissOutcome(outcome.runId)
                        renderStatusStrip()
                    }
                },
            )
        }
    }

    private fun renderLeftPane() {
        val headerSlot = leftHeaderSlot ?: return
        val recycler = sidebarRecycler ?: return
        val c = appearance.colors
        val s = appearance.strings

        searchHandle?.detach()
        searchHandle = null
        headerSlot.removeAllViews()

        if (state.activeTab == 0) {
            if (!model.canDetect && model.battleConfigs.isEmpty() && model.utilityTemplates.isEmpty()) {
                headerSlot.addView(
                    TextView(context).apply {
                        text = s.noPresets
                        setTextColor(c.textMuted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                        setPadding(dp(context, 4), dp(context, 8), dp(context, 4), dp(context, 8))
                    },
                )
                recycler.visibility = View.GONE
            } else {
                if (model.battleConfigs.isNotEmpty()) {
                    headerSlot.addView(
                        TextView(context).apply {
                            text = s.battleConfigs
                            setTextColor(c.textMuted)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                            setTypeface(typeface, Typeface.BOLD)
                            setPadding(dp(context, 2), 0, dp(context, 2), dp(context, 4))
                        },
                    )
                    if (model.battleConfigs.size > QUICK_SEARCH_THRESHOLD) {
                        val sh = OverlaySearchField.create(
                            context = context,
                            appearance = appearance,
                            placeholder = s.searchPlaceholder,
                            initialQuery = state.battleSearchQuery,
                        ) { query ->
                            state.battleSearchQuery = query
                            submitSidebarItems()
                        }
                        sh.setFrozen(frozen)
                        searchHandle = sh
                        headerSlot.addView(
                            sh.root.apply {
                                (layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(context, 4)
                            },
                        )
                    }
                    recycler.visibility = View.VISIBLE
                } else {
                    // Explicit empty battle hint (never silently select FP! — Astra P1 #11).
                    headerSlot.addView(
                        TextView(context).apply {
                            text = s.noBattleConfigsHint
                            setTextColor(c.textMuted)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                            setPadding(dp(context, 4), dp(context, 6), dp(context, 4), dp(context, 6))
                        },
                    )
                    recycler.visibility = View.GONE
                }
            }
        } else {
            if (model.presetsArray.length() == 0) {
                headerSlot.addView(
                    TextView(context).apply {
                        text = s.noPresets
                        setTextColor(c.textMuted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                        setPadding(dp(context, 4), dp(context, 8), dp(context, 4), dp(context, 8))
                    },
                )
                recycler.visibility = View.GONE
            } else {
                recycler.visibility = View.VISIBLE
            }
        }

        submitSidebarItems()
        renderUtilityFooterStrip()
    }

    private fun submitSidebarItems() {
        val adapter = sidebarAdapter ?: return
        val s = appearance.strings
        val items: List<OverlaySidebarItem> = if (state.activeTab == 0) {
            val needle = state.battleSearchQuery.trim().lowercase(Locale.ROOT)
            val filtered = if (needle.isEmpty()) {
                model.battleConfigs
            } else {
                model.battleConfigs.filter { item ->
                    val label = item.optString("label", "").lowercase(Locale.ROOT)
                    val sub = item.optNonBlankString("subtitle")?.lowercase(Locale.ROOT).orEmpty()
                    val badgesMatch = item.optStringList("badges")
                        .any { it.lowercase(Locale.ROOT).contains(needle) }
                    label.contains(needle) || sub.contains(needle) || badgesMatch
                }
            }
            filtered.map { item ->
                val id = item.optString("id", "")
                val isRecent = !model.lastBattleConfigId.isNullOrBlank() && id == model.lastBattleConfigId
                OverlaySidebarItem(
                    stableId = ("tpl:$id").hashCode().toLong() and 0xFFFFFFFFL,
                    id = id,
                    title = item.optString("label", "").ifBlank { id },
                    subtitle = item.optNonBlankString("subtitle"),
                    badgeText = if (isRecent) s.recentTag else null,
                    secondaryBadge = null,
                    warningBadge = false,
                    selected = id == state.selectedTemplateId,
                )
            }
        } else {
            List(model.presetsArray.length()) { idx ->
                val item = model.presetsArray.getJSONObject(idx)
                val id = item.optString("id", "")
                val isRecent = !model.lastPresetId.isNullOrBlank() && id == model.lastPresetId
                val presetServer = item.optNonBlankString("server")
                val serverDisplay = presetServer?.let { s.serverDisplayName(it) }
                val mismatched = state.isPresetServerMismatched(presetServer)
                OverlaySidebarItem(
                    stableId = ("preset:$id:$idx").hashCode().toLong() and 0xFFFFFFFFL,
                    id = id,
                    title = item.optString("label", "").ifBlank { id },
                    subtitle = item.optNonBlankString("subtitle"),
                    badgeText = if (isRecent) s.recentTag else null,
                    secondaryBadge = serverDisplay,
                    warningBadge = mismatched,
                    selected = idx == state.selectedPresetIndex,
                    presetIndex = idx,
                )
            }
        }
        adapter.submitList(items)
    }

    private fun renderUtilityFooterStrip() {
        val footer = leftFooterSlot ?: return
        val c = appearance.colors
        val s = appearance.strings
        footer.removeAllViews()
        if (state.activeTab != 0 || model.utilityTemplates.isEmpty()) {
            footer.visibility = View.GONE
            return
        }
        footer.visibility = View.VISIBLE
        footer.addView(OverlayButtons.dividerView(context, c.border))
        footer.addView(
            TextView(context).apply {
                text = s.utilityModes
                setTextColor(c.textMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                setTypeface(typeface, Typeface.BOLD)
                setPadding(dp(context, 2), dp(context, 5), dp(context, 2), dp(context, 4))
            },
        )
        val utilFlow = OverlayFlowLayout(context, dp(context, 5), dp(context, 5))
        for (tpl in model.utilityTemplates) {
            val id = tpl.optString("id", "")
            val modeKey = tpl.optString("mode", "")
            val chipLabel = tpl.optString("label", "").ifBlank { s.modeDisplayName(modeKey) }
            val isSelected = id == state.selectedTemplateId
            val isDetectedUtil = state.detectionOrigin == OverlayDetectionOrigin.EXPLICIT_MODE &&
                modeKey == state.detectedMode
            val chip = OverlayButtons.pillChip(
                context = context,
                appearance = appearance,
                label = chipLabel,
                selected = isSelected,
                leadingDotColor = if (isDetectedUtil) {
                    if (isSelected) c.onAccent else c.success
                } else {
                    null
                },
                compact = true,
            ) {
                if (!frozen && state.selectedTemplateId != id) {
                    state.selectedTemplateId = id
                    state.inlineErrorBanner = null
                    submitSidebarItems()
                    renderUtilityFooterStrip()
                    renderRightPane(preserveScroll = false)
                }
            }
            OverlayButtons.setButtonEnabled(chip, !frozen)
            utilFlow.addView(chip)
        }
        footer.addView(utilFlow)
    }

    private fun renderRightPane(preserveScroll: Boolean) {
        val headerSlot = rightHeaderContent ?: return
        val body = rightBodyContainer ?: return
        val actionLeft = rightActionLeftSlot ?: return
        val actionRight = rightActionRightSlot ?: return
        val c = appearance.colors
        val s = appearance.strings
        val compact = dimensions.compactDensity
        val largeFont = context.resources.configuration.fontScale >= 1.2f

        headerSlot.removeAllViews()
        body.removeAllViews()
        actionLeft.removeAllViews()
        actionRight.removeAllViews()
        activeOptionsController = null
        startButtonHandle = null
        resetButtonView = null
        presetMismatchToggle = null

        // Inline launch-error banner keeping user's draft intact (Astra P2 #21).
        state.inlineErrorBanner?.let { errorMsg ->
            body.addView(
                OverlayErrorBanner.inlineErrorBanner(
                    context = context,
                    appearance = appearance,
                    title = s.startFailedTitle,
                    message = errorMsg,
                ) {
                    if (!frozen) {
                        state.inlineErrorBanner = null
                        renderRightPane(preserveScroll = true)
                    }
                },
            )
        }

        if (state.activeTab == 0) {
            // STRICT (Astra P1 #11): NO `?: orderedTemplates.firstOrNull()` fallback!
            val template = state.selectedTemplateId?.let { model.templateById[it] }
            val serverBadgeText = s.serverDisplayName(model.resolvedServer)

            if (!model.canDetect || template == null) {
                headerSlot.addView(
                    TextView(context).apply {
                        text = s.modeTitle
                        setTextColor(c.textPrimary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                        setTypeface(typeface, Typeface.BOLD)
                        maxLines = 1
                        ellipsize = TextUtils.TruncateAt.END
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    },
                )
                headerSlot.addView(
                    OverlayButtons.badgePill(context, appearance, serverBadgeText, accented = false).apply {
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                        ).apply { marginStart = dp(context, 6) }
                    },
                )
                val emptyMsg = when {
                    !model.canDetect -> s.noPresets
                    state.detectionOrigin == OverlayDetectionOrigin.UNSUPPORTED_MODE && !state.unsupportedMode.isNullOrBlank() ->
                        "${s.unsupportedMode}: ${s.modeDisplayName(state.unsupportedMode!!)}"
                    model.battleConfigs.isEmpty() -> s.noBattleConfigsHint
                    else -> s.noMatchingConfig
                }
                body.addView(
                    OverlayButtons.emptyStateCard(
                        context = context,
                        appearance = appearance,
                        iconRes = R.drawable.fgaa_sparkles,
                        message = emptyMsg,
                        actionLabel = s.openApp,
                    ) {
                        if (!frozen) callbacks.onOpenAppRequested()
                    },
                )
                // Keep Start explicitly disabled when no valid mode/template is selected (Astra P1 #11).
                val disabledStart = OverlayButtons.primaryButton(
                    context = context,
                    appearance = appearance,
                    label = s.start,
                    iconRes = R.drawable.fgaa_play,
                    compact = true,
                ) {}
                disabledStart.setEnabledState(false)
                startButtonHandle = disabledStart
                actionRight.addView(disabledStart.root)
            } else {
                val tplId = template.optString("id", "")
                val mode = template.optString("mode", "")
                val presetId = CurrentPageLauncher.extractBattlePresetId(template)
                val titleText = template.optString("label", "").ifBlank { s.modeDisplayName(mode) }
                val isRecent = !model.lastBattleConfigId.isNullOrBlank() && tplId == model.lastBattleConfigId
                val isExplicitDetected = state.detectionOrigin == OverlayDetectionOrigin.EXPLICIT_MODE &&
                    mode == state.detectedMode

                headerSlot.addView(
                    TextView(context).apply {
                        text = titleText
                        setTextColor(c.textPrimary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                        setTypeface(typeface, Typeface.BOLD)
                        maxLines = 1
                        ellipsize = TextUtils.TruncateAt.END
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    },
                )
                // Server badge is ALWAYS visible (Astra P2 #18).
                headerSlot.addView(
                    OverlayButtons.badgePill(context, appearance, serverBadgeText, accented = false).apply {
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                        ).apply { marginStart = dp(context, 6) }
                    },
                )
                // Under large font scale, suppress secondary badges to keep title & server readable (Astra P2 #18).
                if (!largeFont) {
                    val secondaryBadges = buildList {
                        if (isExplicitDetected) add(s.detectedPrefix)
                        if (isRecent) add(s.recentTag)
                        addAll(template.optStringList("badges").take(1))
                    }
                    for (badge in secondaryBadges.take(2)) {
                        headerSlot.addView(
                            OverlayButtons.badgePill(
                                context = context,
                                appearance = appearance,
                                text = badge,
                                accented = badge == s.detectedPrefix || badge == s.recentTag,
                            ).apply {
                                layoutParams = LinearLayout.LayoutParams(
                                    LinearLayout.LayoutParams.WRAP_CONTENT,
                                    LinearLayout.LayoutParams.WRAP_CONTENT,
                                ).apply { marginStart = dp(context, 5) }
                            },
                        )
                    }
                }

                if (mode == "Battle") {
                    val rBtn = OverlayButtons.secondaryButton(
                        context = context,
                        appearance = appearance,
                        label = s.resetLimits,
                        compact = true,
                    ) {
                        if (!frozen) activeOptionsController?.resetLimits()
                    }
                    resetButtonView = rBtn
                    actionLeft.addView(rBtn)
                }

                val startHandle = OverlayButtons.primaryButton(
                    context = context,
                    appearance = appearance,
                    label = state.formatStartButtonLabel(s, model.resolvedServer, mode, presetId),
                    iconRes = R.drawable.fgaa_play,
                    compact = true,
                ) {
                    if (frozen) return@primaryButton
                    val ctrl = activeOptionsController ?: return@primaryButton
                    if (!state.canStartCurrentPage(model.resolvedServer, mode, hasSelectedTemplate = true, presetId = presetId)) return@primaryButton
                    val collected = ctrl.validateAndCollect() ?: return@primaryButton
                    callbacks.onLaunchCurrentPage(template, collected.first, collected.second)
                }
                startButtonHandle = startHandle
                actionRight.addView(startHandle.root)

                activeOptionsController = OverlayOptionsForm.populate(
                    context = context,
                    container = body,
                    appearance = appearance,
                    server = model.resolvedServer,
                    template = template,
                    workbenchState = state,
                    compactDensity = compact,
                    initiallyFrozen = frozen,
                    onResetStateChanged = { hasCustom ->
                        resetButtonView?.let { OverlayButtons.setButtonEnabled(it, !frozen && hasCustom) }
                    },
                    onDraftMutated = {
                        startButtonHandle?.setLabel(state.formatStartButtonLabel(s, model.resolvedServer, mode, presetId))
                        updateActionButtonsState()
                    },
                )
            }
        } else {
            val presetCount = model.presetsArray.length()
            if (presetCount == 0 || state.selectedPresetIndex !in 0 until presetCount) {
                headerSlot.addView(
                    TextView(context).apply {
                        text = s.presetsTab
                        setTextColor(c.textPrimary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                        setTypeface(typeface, Typeface.BOLD)
                    },
                )
                body.addView(
                    OverlayButtons.emptyStateCard(
                        context = context,
                        appearance = appearance,
                        iconRes = R.drawable.fgaa_list,
                        message = s.noPresets,
                        actionLabel = s.openApp,
                    ) {
                        if (!frozen) callbacks.onOpenAppRequested()
                    },
                )
            } else {
                val preset = model.presetsArray.getJSONObject(state.selectedPresetIndex)
                val presetId = preset.optString("id", "")
                val title = preset.optString("label", "").ifBlank { presetId }
                val subtitle = preset.optNonBlankString("subtitle")
                val presetServer = preset.optNonBlankString("server")
                val presetServerDisplay = presetServer?.let { s.serverDisplayName(it) }
                val mismatched = state.isPresetServerMismatched(presetServer)
                val isRecent = !model.lastPresetId.isNullOrBlank() && presetId == model.lastPresetId
                val rawBadges = preset.optStringList("badges")

                headerSlot.addView(
                    TextView(context).apply {
                        text = title
                        setTextColor(c.textPrimary)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                        setTypeface(typeface, Typeface.BOLD)
                        maxLines = 1
                        ellipsize = TextUtils.TruncateAt.END
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    },
                )
                // Always display the preset's actual execution server in header (Astra P1 #12).
                if (!presetServerDisplay.isNullOrBlank()) {
                    headerSlot.addView(
                        OverlayButtons.badgePill(
                            context = context,
                            appearance = appearance,
                            text = presetServerDisplay,
                            accented = !mismatched,
                            warning = mismatched,
                        ).apply {
                            layoutParams = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.WRAP_CONTENT,
                                LinearLayout.LayoutParams.WRAP_CONTENT,
                            ).apply { marginStart = dp(context, 6) }
                        },
                    )
                }

                val detailCard = OverlayButtons.sectionCard(context, appearance, compact)
                if (!subtitle.isNullOrBlank()) {
                    detailCard.addView(
                        TextView(context).apply {
                            text = subtitle
                            setTextColor(c.textPrimary)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                        },
                    )
                }
                val badges = buildList {
                    if (isRecent) add(s.recentTag)
                    if (!presetServerDisplay.isNullOrBlank()) add(presetServerDisplay)
                    preset.optNonBlankString("mode")?.let { add(s.modeDisplayName(it)) }
                    rawBadges.forEach { b -> if (b !in this) add(b) }
                }
                if (badges.isNotEmpty()) {
                    val badgeFlow = OverlayFlowLayout(context, dp(context, 6), dp(context, 6)).apply {
                        if (!subtitle.isNullOrBlank()) setPadding(0, dp(context, 8), 0, 0)
                    }
                    badges.forEachIndexed { i, b ->
                        val isServerPill = b == presetServerDisplay
                        badgeFlow.addView(
                            OverlayButtons.badgePill(
                                context = context,
                                appearance = appearance,
                                text = b,
                                accented = i == 0 && !mismatched,
                                warning = isServerPill && mismatched,
                            ),
                        )
                    }
                    detailCard.addView(badgeFlow)
                } else if (subtitle.isNullOrBlank()) {
                    detailCard.addView(
                        TextView(context).apply {
                            text = s.noExtraOptionsHint
                            setTextColor(c.textSecondary)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                        },
                    )
                }
                body.addView(detailCard)

                // Explicit foreground server mismatch guard (Astra P1 #12).
                if (mismatched && presetServerDisplay != null && state.foregroundServer != null) {
                    val fgDisplay = s.serverDisplayName(state.foregroundServer!!)
                    val (warningBanner, toggleHandle) = OverlayErrorBanner.confirmationWarningBanner(
                        context = context,
                        appearance = appearance,
                        title = s.serverMismatchTitle,
                        warningText = s.formatServerMismatchWarning(presetServerDisplay, fgDisplay),
                        initialConfirmed = state.serverMismatchConfirmedPresetId == presetId,
                        enabled = !frozen,
                    ) { confirmed ->
                        if (!frozen) {
                            state.serverMismatchConfirmedPresetId = if (confirmed) presetId else null
                            updateActionButtonsState()
                        }
                    }
                    presetMismatchToggle = toggleHandle
                    body.addView(warningBanner)
                }

                // Target server summary near Start CTA (Astra P1 #12).
                if (!presetServerDisplay.isNullOrBlank()) {
                    actionLeft.addView(
                        TextView(context).apply {
                            text = "${s.serverLabel}: $presetServerDisplay"
                            setTextColor(if (mismatched) c.warning else c.textSecondary)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                            setTypeface(typeface, if (mismatched) Typeface.BOLD else Typeface.NORMAL)
                            maxLines = 1
                            ellipsize = TextUtils.TruncateAt.END
                        },
                    )
                }

                val startHandle = OverlayButtons.primaryButton(
                    context = context,
                    appearance = appearance,
                    label = s.start,
                    iconRes = R.drawable.fgaa_play,
                    compact = true,
                ) {
                    if (frozen) return@primaryButton
                    if (!state.canStartPreset(presetId, presetServer)) return@primaryButton
                    callbacks.onLaunchPreset(presetId)
                }
                startButtonHandle = startHandle
                actionRight.addView(startHandle.root)
            }
        }

        updateActionButtonsState()
        if (!preserveScroll) {
            rightScrollView?.scrollTo(0, 0)
        }
    }

    private fun updateActionButtonsState() {
        val resetAllowed = !frozen && (activeOptionsController?.hasResettableLimits() == true)
        resetButtonView?.let { OverlayButtons.setButtonEnabled(it, resetAllowed) }

        val canStart = if (frozen) {
            false
        } else if (state.activeTab == 0) {
            val tpl = state.selectedTemplateId?.let { model.templateById[it] }
            val mode = tpl?.optString("mode", "").orEmpty()
            val presetId = tpl?.let { CurrentPageLauncher.extractBattlePresetId(it) }
            model.canDetect && state.canStartCurrentPage(
                model.resolvedServer,
                mode,
                hasSelectedTemplate = tpl != null,
                presetId = presetId,
            )
        } else {
            val idx = state.selectedPresetIndex
            if (idx in 0 until model.presetsArray.length()) {
                val preset = model.presetsArray.getJSONObject(idx)
                state.canStartPreset(preset.optString("id", ""), preset.optNonBlankString("server"))
            } else {
                false
            }
        }
        startButtonHandle?.setEnabledState(canStart)
    }
}
