package io.github.heptagon196.fgaa.overlay

import android.app.Dialog
import android.content.ComponentCallbacks
import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.SystemClock
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.Window
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ScrollView
import kotlin.math.roundToInt

/**
 * Full-screen (`MATCH_PARENT × MATCH_PARENT`) translucent MXU-styled Dialog for Android overlays.
 *
 * Hardened against spurious auto-dismissal on Android 14–16 / HyperOS and IME / rotation clipping (Astra P1 #15):
 * - Disables platform `setCanceledOnTouchOutside(true)` (`PhoneWindow.shouldCloseOnTouch`).
 * - Tracks `shownAtUptimeMs` and delegates backdrop taps to [BackdropTapGuard] (350ms open-grace +
 *   `pointerId` + `touchSlop` + multi-touch rejection).
 * - Uses real `WindowInsets.Type.ime() | systemBars() | displayCutout()` listeners instead of deprecated
 *   `SOFT_INPUT_ADJUST_RESIZE` static height assumptions, dynamically resizing & scrolling focused inputs into view.
 * - Class name contains "Dialog" so [io.github.heptagon196.fgaa.OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent]
 *   ignores its Accessibility window events.
 */
internal class OverlayDialog(
    context: Context,
    windowType: Int,
) : Dialog(context) {
    @Volatile var shownAtUptimeMs: Long = 0L
        private set
    @Volatile var backdropDismissAllowed: Boolean = true

    private var configCallbacks: ComponentCallbacks? = null

    init {
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        window?.apply {
            setType(windowType)
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            addFlags(WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN)
            clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            clearFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
            if (Build.VERSION.SDK_INT >= 30) {
                @Suppress("DEPRECATION")
                setDecorFitsSystemWindows(false)
                setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
            } else {
                @Suppress("DEPRECATION")
                setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            }
            if (Build.VERSION.SDK_INT >= 28) {
                attributes = attributes.apply {
                    layoutInDisplayCutoutMode =
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
        }
        setCanceledOnTouchOutside(false)
        setCancelable(true)
    }

    fun registerConfigurationObserver(onConfigChanged: (Configuration) -> Unit) {
        unregisterConfigurationObserver()
        val cb = object : ComponentCallbacks {
            override fun onConfigurationChanged(newConfig: Configuration) {
                onConfigChanged(newConfig)
            }

            @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
            override fun onLowMemory() = Unit
        }
        configCallbacks = cb
        runCatching { context.applicationContext.registerComponentCallbacks(cb) }
    }

    fun unregisterConfigurationObserver() {
        configCallbacks?.let { cb ->
            runCatching { context.applicationContext.unregisterComponentCallbacks(cb) }
        }
        configCallbacks = null
    }

    override fun show() {
        shownAtUptimeMs = SystemClock.uptimeMillis()
        super.show()
        window?.setLayout(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
        )
    }

    override fun dismiss() {
        unregisterConfigurationObserver()
        super.dismiss()
    }
}

/** Vertical LinearLayout that dynamically caps its measured height so dialogs never overflow safe areas. */
internal class MaxHeightLinearLayout(
    context: Context,
    var maxHeightPx: Int,
) : android.widget.LinearLayout(context) {
    init {
        orientation = VERTICAL
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val cappedSpec = if (maxHeightPx > 0) {
            val mode = MeasureSpec.getMode(heightMeasureSpec)
            val size = MeasureSpec.getSize(heightMeasureSpec)
            when (mode) {
                MeasureSpec.UNSPECIFIED -> MeasureSpec.makeMeasureSpec(maxHeightPx, MeasureSpec.AT_MOST)
                MeasureSpec.AT_MOST -> MeasureSpec.makeMeasureSpec(minOf(size, maxHeightPx), MeasureSpec.AT_MOST)
                MeasureSpec.EXACTLY -> MeasureSpec.makeMeasureSpec(minOf(size, maxHeightPx), MeasureSpec.EXACTLY)
                else -> heightMeasureSpec
            }
        } else {
            heightMeasureSpec
        }
        super.onMeasure(widthMeasureSpec, cappedSpec)
    }
}

/**
 * Window controller managing [OverlayDialog]'s backdrop touch guard, dynamic IME/systemBar/cutout
 * `WindowInsets`, rotation/resize layout updates, and focused-input scroll-into-view (Astra P1 #15).
 */
internal object OverlayWindowController {
    private const val BACKDROP_DIM_COLOR: Int = 0x8C000000.toInt()

    fun extractInsets(insets: WindowInsets): OverlayWindowInsets {
        if (Build.VERSION.SDK_INT >= 30) {
            val barsAndCutout = insets.getInsets(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
            )
            val ime = insets.getInsets(WindowInsets.Type.ime())
            return OverlayWindowInsets(
                leftPx = barsAndCutout.left,
                topPx = barsAndCutout.top,
                rightPx = barsAndCutout.right,
                bottomPx = barsAndCutout.bottom,
                imeBottomPx = ime.bottom,
            )
        }
        @Suppress("DEPRECATION")
        var left = insets.systemWindowInsetLeft
        @Suppress("DEPRECATION")
        var top = insets.systemWindowInsetTop
        @Suppress("DEPRECATION")
        var right = insets.systemWindowInsetRight
        @Suppress("DEPRECATION")
        val bottom = insets.systemWindowInsetBottom
        if (Build.VERSION.SDK_INT >= 28) {
            insets.displayCutout?.let { cutout ->
                left = maxOf(left, cutout.safeInsetLeft)
                top = maxOf(top, cutout.safeInsetTop)
                right = maxOf(right, cutout.safeInsetRight)
            }
        }
        return OverlayWindowInsets(
            leftPx = left,
            topPx = top,
            rightPx = right,
            bottomPx = bottom,
            imeBottomPx = 0,
        )
    }

    /**
     * Scrolls [target] cleanly into view inside the nearest ancestor [ScrollView], accounting
     * for IME resize animations on compact landscape screens (Astra P1 #15).
     */
    fun scrollFocusedViewIntoView(target: View) {
        var parent = target.parent
        var scrollView: ScrollView? = null
        while (parent is View) {
            if (parent is ScrollView) {
                scrollView = parent
                break
            }
            parent = parent.parent
        }
        val sv = scrollView ?: return
        target.post {
            val rect = Rect(0, 0, target.width.coerceAtLeast(1), target.height.coerceAtLeast(1))
            runCatching { sv.requestChildRectangleOnScreen(target, rect, false) }
        }
    }

    /**
     * Wraps [card] in a full-screen dim backdrop (`#8C000000`) wired with:
     * - [BackdropTapGuard] (350ms open-grace + `pointerId` + `touchSlop` + multi-touch rejection)
     * - Dynamic `WindowInsets` padding + callback whenever IME/cutout/window dimensions change
     */
    fun attachBackdropContent(
        dialog: OverlayDialog,
        context: Context,
        card: View,
        cardWidthPx: Int,
        cardHeightPx: Int,
        onBackdropDismiss: () -> Unit,
        onWindowGeometryChanged: ((windowW: Int, windowH: Int, insets: OverlayWindowInsets) -> Unit)? = null,
    ): FrameLayout {
        card.isClickable = true
        card.isFocusable = true
        card.setOnClickListener { /* consume */ }

        val backdrop = FrameLayout(context).apply {
            setBackgroundColor(BACKDROP_DIM_COLOR)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            addView(
                card,
                FrameLayout.LayoutParams(cardWidthPx, cardHeightPx, Gravity.CENTER),
            )
        }

        val slop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
        val tapGuard = BackdropTapGuard(touchSlopPx = slop)
        val cardHitRect = Rect()

        backdrop.setOnTouchListener { _, event ->
            card.getHitRect(cardHitRect)
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    val inside = cardHitRect.contains(event.x.roundToInt(), event.y.roundToInt())
                    tapGuard.onDown(
                        pointerId = event.getPointerId(0),
                        x = event.x,
                        y = event.y,
                        insideCard = inside,
                        shownAtUptimeMs = dialog.shownAtUptimeMs,
                        nowUptimeMs = SystemClock.uptimeMillis(),
                        dismissAllowed = dialog.backdropDismissAllowed,
                    )
                    true
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    tapGuard.onPointerDown()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    if (event.pointerCount > 0) {
                        tapGuard.onMove(event.getPointerId(0), event.x, event.y)
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    val idx = event.actionIndex
                    val inside = cardHitRect.contains(event.getX(idx).roundToInt(), event.getY(idx).roundToInt())
                    val shouldDismiss = tapGuard.onUp(
                        pointerId = event.getPointerId(idx),
                        x = event.getX(idx),
                        y = event.getY(idx),
                        insideCard = inside,
                        shownAtUptimeMs = dialog.shownAtUptimeMs,
                        nowUptimeMs = SystemClock.uptimeMillis(),
                        dismissAllowed = dialog.backdropDismissAllowed,
                    )
                    if (shouldDismiss) {
                        android.util.Log.i("FGAA", "OverlayDialog dismissed by userBackdrop")
                        onBackdropDismiss()
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> {
                    tapGuard.onCancel()
                    true
                }
                else -> false
            }
        }

        var latestInsets = OverlayWindowInsets()
        var lastAppliedW = 0
        var lastAppliedH = 0
        var lastAppliedInsets: OverlayWindowInsets? = null

        fun applyGeometryIfChanged(w: Int, h: Int, insets: OverlayWindowInsets) {
            if (w <= 0 || h <= 0) return
            if (w == lastAppliedW && h == lastAppliedH && insets == lastAppliedInsets) return
            val imeJustOpened = (lastAppliedInsets?.imeBottomPx ?: 0) == 0 && insets.imeBottomPx > 0
            lastAppliedW = w
            lastAppliedH = h
            lastAppliedInsets = insets
            backdrop.setPadding(insets.leftPx, insets.topPx, insets.rightPx, insets.effectiveBottomPx)
            onWindowGeometryChanged?.invoke(w, h, insets)
            if (imeJustOpened) {
                dialog.currentFocus?.let { focused -> scrollFocusedViewIntoView(focused) }
            }
        }

        backdrop.setOnApplyWindowInsetsListener { v, insets ->
            latestInsets = extractInsets(insets)
            val w = if (v.width > 0) v.width else context.resources.displayMetrics.widthPixels
            val h = if (v.height > 0) v.height else context.resources.displayMetrics.heightPixels
            applyGeometryIfChanged(w, h, latestInsets)
            insets
        }

        backdrop.addOnLayoutChangeListener { v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            val w = right - left
            val h = bottom - top
            if (w != (oldRight - oldLeft) || h != (oldBottom - oldTop)) {
                applyGeometryIfChanged(w, h, latestInsets)
            }
        }

        dialog.setContentView(backdrop)
        return backdrop
    }
}
