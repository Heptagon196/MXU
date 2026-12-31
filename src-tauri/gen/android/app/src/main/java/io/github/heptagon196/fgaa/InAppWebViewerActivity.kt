package io.github.heptagon196.fgaa

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.animation.AccelerateInterpolator
import android.view.animation.DecelerateInterpolator
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.abs
import kotlin.math.max

/**
 * Native top-level Android WebView presented as a translucent BottomSheet modal with a visible
 * top gap, rounded top corners, grabber pill, tap-scrim dismissal, and smooth drag-down-to-close.
 *
 * Unlike an embedded `<iframe>`, this hosts a genuine first-party `android.webkit.WebView` with
 * normal cookie persistence (avoiding cross-origin cookie loops on sites such as Mooncell) while
 * exposing zero JS bridges or Tauri IPC.
 */
class InAppWebViewerActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_TITLE = "title"

        fun validateHttpUrl(raw: String?): Uri? {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty()) return null
            val uri = try {
                Uri.parse(trimmed)
            } catch (_: Exception) {
                return null
            }
            val scheme = uri.scheme?.lowercase()
            if (scheme != "http" && scheme != "https") return null
            if (uri.host.isNullOrBlank()) return null
            return uri
        }
    }

    private lateinit var scrimView: View
    private lateinit var sheetContainer: LinearLayout
    private lateinit var webView: WebView
    private lateinit var titleView: TextView
    private lateinit var subtitleView: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var backBtn: TextView
    private var currentUrl: String = ""
    private var isDismissing = false
    private var lastSystemBarsTop = 0
    private var lastSystemBarsBottom = 0
    private var lastSystemBarsLeft = 0
    private var lastSystemBarsRight = 0

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics,
        ).toInt()

    private fun dpFloat(value: Float): Float =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            resources.displayMetrics,
        )

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val initialUri = validateHttpUrl(intent.getStringExtra(EXTRA_URL))
        if (initialUri == null) {
            finish()
            return
        }
        currentUrl = initialUri.toString()
        val initialTitle = intent.getStringExtra(EXTRA_TITLE)?.trim().orEmpty()
            .ifEmpty { initialUri.host.orEmpty() }

        val isDark =
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
        val sheetBgColor = if (isDark) Color.parseColor("#11161C") else Color.parseColor("#FFFFFF")
        val barColor = if (isDark) Color.parseColor("#171E26") else Color.parseColor("#F8FAFC")
        val dividerColor = if (isDark) Color.parseColor("#2A3441") else Color.parseColor("#E2E8F0")
        val handleColor = if (isDark) Color.parseColor("#475569") else Color.parseColor("#CBD5E1")
        val textPrimary = if (isDark) Color.parseColor("#F1F5F9") else Color.parseColor("#0F172A")
        val textSecondary = if (isDark) Color.parseColor("#94A3B8") else Color.parseColor("#64748B")
        val accentColor = if (isDark) Color.parseColor("#60A5FA") else Color.parseColor("#1D4ED8")
        val accentBgColor = if (isDark) Color.parseColor("#1E3A5F") else Color.parseColor("#DBEAFE")

        WindowCompat.setDecorFitsSystemWindows(window, false)
        val insetsController = WindowInsetsControllerCompat(window, window.decorView)
        insetsController.isAppearanceLightStatusBars = false
        insetsController.isAppearanceLightNavigationBars = !isDark

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
        }

        // Dimmed backdrop scrim; tapping the exposed top/side gap closes the sheet
        scrimView = View(this).apply {
            setBackgroundColor(Color.argb(132, 0, 0, 0))
            alpha = 0f
            setOnClickListener { dismissWithAnimation() }
        }
        root.addView(
            scrimView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        val cornerRadiusPx = dpFloat(20f)
        sheetContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isClickable = true
            isFocusable = true
            elevation = dpFloat(16f)
            background = GradientDrawable().apply {
                setColor(sheetBgColor)
                cornerRadii = floatArrayOf(
                    cornerRadiusPx, cornerRadiusPx,
                    cornerRadiusPx, cornerRadiusPx,
                    0f, 0f,
                    0f, 0f,
                )
            }
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(
                        0,
                        0,
                        view.width,
                        view.height + cornerRadiusPx.toInt(),
                        cornerRadiusPx,
                    )
                }
            }
            clipToOutline = true
        }

        // Draggable header zone (grabber pill + title bar)
        val headerContainer = DraggableSheetHeader(
            context = this,
            onDragDelta = { dy ->
                val clamped = dy.coerceAtLeast(0f)
                sheetContainer.translationY = clamped
                val height = sheetContainer.height.coerceAtLeast(1).toFloat()
                scrimView.alpha = (1f - (clamped / height) * 0.9f).coerceIn(0f, 1f)
            },
            onDragEnd = { dy, velocityY ->
                val threshold = max(dpFloat(96f), sheetContainer.height * 0.22f)
                val flingThreshold = dpFloat(700f)
                if (dy >= threshold || velocityY >= flingThreshold) {
                    dismissWithAnimation()
                } else {
                    sheetContainer.animate()
                        .translationY(0f)
                        .setDuration(200)
                        .setInterpolator(DecelerateInterpolator(1.6f))
                        .start()
                    scrimView.animate()
                        .alpha(1f)
                        .setDuration(200)
                        .start()
                }
            },
        ).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(barColor)
        }

        // Centered grabber pill
        val handleWrap = FrameLayout(this).apply {
            setPadding(0, dp(8), 0, dp(2))
        }
        val handlePill = View(this).apply {
            background = GradientDrawable().apply {
                setColor(handleColor)
                cornerRadius = dpFloat(99f)
            }
        }
        handleWrap.addView(
            handlePill,
            FrameLayout.LayoutParams(dp(38), dp(4), Gravity.CENTER),
        )
        headerContainer.addView(
            handleWrap,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )

        val toolbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(2), dp(8), dp(6))
            minimumHeight = dp(46)
        }

        fun makeActionButton(symbol: String, desc: String, onClick: () -> Unit): TextView {
            return TextView(this).apply {
                text = symbol
                contentDescription = desc
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
                setTextColor(textPrimary)
                gravity = Gravity.CENTER
                minWidth = dp(38)
                minHeight = dp(38)
                setPadding(dp(6), dp(4), dp(6), dp(4))
                val outValue = TypedValue()
                theme.resolveAttribute(
                    android.R.attr.selectableItemBackgroundBorderless,
                    outValue,
                    true,
                )
                setBackgroundResource(outValue.resourceId)
                setOnClickListener { onClick() }
            }
        }

        val titleColumn = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(2), 0, dp(8), 0)
        }
        titleView = TextView(this).apply {
            text = initialTitle
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(textPrimary)
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
        }
        subtitleView = TextView(this).apply {
            text = initialUri.host.orEmpty()
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTextColor(textSecondary)
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
        }
        titleColumn.addView(titleView)
        titleColumn.addView(subtitleView)

        backBtn = makeActionButton("‹", "Back") {
            if (::webView.isInitialized && webView.canGoBack()) {
                webView.goBack()
            }
        }.apply {
            alpha = 0.35f
            isEnabled = false
        }

        val reloadBtn = makeActionButton("↻", "Reload") {
            if (::webView.isInitialized) {
                webView.reload()
            }
        }

        val externalBtn = TextView(this).apply {
            text = "↗"
            contentDescription = "Open in browser"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(accentColor)
            gravity = Gravity.CENTER
            minWidth = dp(34)
            minHeight = dp(34)
            setPadding(dp(8), dp(4), dp(8), dp(4))
            background = GradientDrawable().apply {
                setColor(accentBgColor)
                cornerRadius = dpFloat(10f)
            }
            setOnClickListener { openInSystemBrowser(currentUrl) }
        }

        val closeBtn = makeActionButton("✕", "Close") { dismissWithAnimation() }

        toolbar.addView(
            titleColumn,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        toolbar.addView(backBtn)
        toolbar.addView(reloadBtn)
        toolbar.addView(
            externalBtn,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(4)
                marginEnd = dp(4)
            },
        )
        toolbar.addView(closeBtn)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            visibility = View.GONE
            progressDrawable.setTint(accentColor)
        }

        val divider = View(this).apply {
            setBackgroundColor(dividerColor)
        }

        headerContainer.addView(
            toolbar,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
        headerContainer.addView(
            progressBar,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(2)),
        )
        headerContainer.addView(
            divider,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)),
        )

        webView = WebView(this).apply {
            setBackgroundColor(sheetBgColor)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.setSupportZoom(true)
            settings.builtInZoomControls = true
            settings.displayZoomControls = false
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.cacheMode = WebSettings.LOAD_DEFAULT
        }

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val uri = request.url ?: return false
                val scheme = uri.scheme?.lowercase()
                if (scheme == "http" || scheme == "https") {
                    currentUrl = uri.toString()
                    subtitleView.text = uri.host.orEmpty()
                    return false
                }
                if (scheme == "javascript" || scheme == "file" || scheme == "content" || scheme == "data") {
                    return true
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Exception) {
                    true
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (!url.isNullOrBlank()) {
                    currentUrl = url
                    val host = try { Uri.parse(url).host.orEmpty() } catch (_: Exception) { "" }
                    if (host.isNotEmpty()) subtitleView.text = host
                }
                updateNavButtons()
                CookieManager.getInstance().flush()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
                updateNavButtons()
            }

            override fun onReceivedTitle(view: WebView?, title: String?) {
                val clean = title?.trim().orEmpty()
                if (clean.isNotEmpty()) {
                    titleView.text = clean
                }
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                val hitUrl = view?.hitTestResult?.extra
                val validated = validateHttpUrl(hitUrl)
                if (validated != null && view != null) {
                    view.loadUrl(validated.toString())
                    return false
                }
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val tempWebView = WebView(this@InAppWebViewerActivity).apply {
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            v: WebView,
                            request: WebResourceRequest,
                        ): Boolean {
                            val target = validateHttpUrl(request.url?.toString())
                            if (target != null && ::webView.isInitialized) {
                                webView.loadUrl(target.toString())
                            }
                            v.destroy()
                            return true
                        }
                    }
                }
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                return true
            }
        }

        sheetContainer.addView(
            headerContainer,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
        sheetContainer.addView(
            webView,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
        )

        root.addView(
            sheetContainer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            ),
        )

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            lastSystemBarsTop = sysBars.top
            lastSystemBarsBottom = sysBars.bottom
            lastSystemBarsLeft = sysBars.left
            lastSystemBarsRight = sysBars.right
            applySheetGeometry()
            insets
        }

        setContentView(root)
        applySheetGeometry()

        // Smooth slide-up entry animation
        sheetContainer.visibility = View.INVISIBLE
        sheetContainer.post {
            val startOffset = sheetContainer.height.takeIf { it > 0 }?.toFloat()
                ?: resources.displayMetrics.heightPixels.toFloat()
            sheetContainer.translationY = startOffset
            sheetContainer.visibility = View.VISIBLE
            sheetContainer.animate()
                .translationY(0f)
                .setDuration(240)
                .setInterpolator(DecelerateInterpolator(1.8f))
                .start()
            scrimView.animate()
                .alpha(1f)
                .setDuration(220)
                .start()
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (::webView.isInitialized && webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        dismissWithAnimation()
                    }
                }
            },
        )

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(currentUrl)
        }
    }

    private fun applySheetGeometry() {
        if (!::sheetContainer.isInitialized) return
        val dm = resources.displayMetrics
        val screenW = dm.widthPixels
        val screenH = dm.heightPixels
        val isLandscape = screenW >= screenH
        // Leave clear top breathing room showing the underlying app behind the dimmed scrim
        val topGap = if (isLandscape) {
            max(lastSystemBarsTop + dp(24), (screenH * 0.085f).toInt())
        } else {
            max(lastSystemBarsTop + dp(32), (screenH * 0.09f).toInt())
        }
        val sideMargin = if (isLandscape && screenW >= dp(680)) dp(20) else 0
        val lp = (sheetContainer.layoutParams as? FrameLayout.LayoutParams)
            ?: FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            )
        lp.topMargin = topGap
        lp.leftMargin = lastSystemBarsLeft + sideMargin
        lp.rightMargin = lastSystemBarsRight + sideMargin
        lp.bottomMargin = 0
        sheetContainer.layoutParams = lp
        sheetContainer.setPadding(0, 0, 0, lastSystemBarsBottom)
    }

    private fun dismissWithAnimation() {
        if (isDismissing) return
        isDismissing = true
        val targetY = sheetContainer.height.takeIf { it > 0 }?.toFloat()
            ?: resources.displayMetrics.heightPixels.toFloat()
        scrimView.animate()
            .alpha(0f)
            .setDuration(180)
            .start()
        sheetContainer.animate()
            .translationY(targetY)
            .setDuration(190)
            .setInterpolator(AccelerateInterpolator(1.4f))
            .withEndAction {
                finish()
                if (Build.VERSION.SDK_INT >= 34) {
                    overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
                } else {
                    @Suppress("DEPRECATION")
                    overridePendingTransition(0, 0)
                }
            }
            .start()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applySheetGeometry()
    }

    private fun updateNavButtons() {
        if (!::webView.isInitialized || !::backBtn.isInitialized) return
        val canBack = webView.canGoBack()
        backBtn.isEnabled = canBack
        backBtn.alpha = if (canBack) 1.0f else 0.35f
    }

    private fun openInSystemBrowser(url: String) {
        val uri = validateHttpUrl(url) ?: return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            // No external browser available
        }
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.onPause()
            CookieManager.getInstance().flush()
        }
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.onResume()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::webView.isInitialized) {
            webView.saveState(outState)
        }
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            CookieManager.getInstance().flush()
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.destroy()
        }
        super.onDestroy()
    }

    /**
     * Header container supporting smooth vertical drag-down-to-dismiss while preserving normal
     * taps on toolbar buttons via `scaledTouchSlop`.
     */
    private class DraggableSheetHeader(
        context: android.content.Context,
        private val onDragDelta: (Float) -> Unit,
        private val onDragEnd: (Float, Float) -> Unit,
    ) : LinearLayout(context) {
        private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
        private var startRawX = 0f
        private var startRawY = 0f
        private var dragging = false
        private var velocityTracker: VelocityTracker? = null

        override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startRawX = ev.rawX
                    startRawY = ev.rawY
                    dragging = false
                    velocityTracker?.recycle()
                    velocityTracker = VelocityTracker.obtain().apply { addMovement(ev) }
                    return false
                }
                MotionEvent.ACTION_MOVE -> {
                    velocityTracker?.addMovement(ev)
                    val dx = ev.rawX - startRawX
                    val dy = ev.rawY - startRawY
                    if (dy > touchSlop && dy > abs(dx)) {
                        dragging = true
                        return true
                    }
                    return false
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    velocityTracker?.recycle()
                    velocityTracker = null
                    dragging = false
                    return false
                }
            }
            return super.onInterceptTouchEvent(ev)
        }

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouchEvent(ev: MotionEvent): Boolean {
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startRawX = ev.rawX
                    startRawY = ev.rawY
                    dragging = false
                    velocityTracker?.recycle()
                    velocityTracker = VelocityTracker.obtain().apply { addMovement(ev) }
                    return true
                }
                MotionEvent.ACTION_MOVE -> {
                    velocityTracker?.addMovement(ev)
                    val dy = ev.rawY - startRawY
                    if (!dragging && dy > touchSlop) {
                        dragging = true
                    }
                    if (dragging) {
                        onDragDelta(dy.coerceAtLeast(0f))
                    }
                    return true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    velocityTracker?.addMovement(ev)
                    velocityTracker?.computeCurrentVelocity(1000)
                    val vy = velocityTracker?.yVelocity ?: 0f
                    val dy = (ev.rawY - startRawY).coerceAtLeast(0f)
                    velocityTracker?.recycle()
                    velocityTracker = null
                    if (dragging) {
                        onDragEnd(dy, vy)
                    }
                    dragging = false
                    return true
                }
            }
            return super.onTouchEvent(ev)
        }
    }
}
