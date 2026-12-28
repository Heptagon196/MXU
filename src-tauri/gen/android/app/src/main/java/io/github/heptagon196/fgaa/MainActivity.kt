package io.github.heptagon196.fgaa

import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Bundle
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Pure JVM-testable WebView background/screensaver hibernation & RAM-cache trim controller (B4 + Item 2a).
 *
 * - Delays `WebView.onPause()` slightly after `onStop()` or screensaver activation (`flushDelayMs`)
 *   so JS `visibilitychange`/flush handlers complete cleanly before pausing WebView compositing.
 * - During Independent Display black-screen screensaver (where `MainActivity` remains foreground),
 *   also hides `WebView` (`hideWebView`) once the flush delay elapses so WebView stops rendering
 *   under the native black overlay while touch-to-wake on the overlay continues working cleanly.
 * - Resumes `WebView.onResume()` and restores visibility (`showWebView`) immediately on foreground
 *   return or screensaver wake, cancelling any pending pause.
 * - Calls `WebView.clearCache(false)` (RAM only) on `onTrimMemory(level >= TRIM_MEMORY_BACKGROUND)`
 *   and `onLowMemory()`.
 * - NEVER calls `WebView.pauseTimers()` (which would stall global WebView timers & Tauri IPC).
 */
internal class MainActivityWebViewLifecycle(
    private val flushDelayMs: Long = DEFAULT_VISIBILITY_FLUSH_DELAY_MS,
    private val scheduleDelayed: (delayMs: Long, action: Runnable) -> Unit,
    private val cancelScheduled: (action: Runnable) -> Unit,
    private val pauseWebView: () -> Unit,
    private val resumeWebView: () -> Unit,
    private val clearWebViewRamCache: () -> Unit,
    private val hideWebView: () -> Unit = {},
    private val showWebView: () -> Unit = {},
) {
    private var destroyed = false
    private var foreground = false
    private var screensaverActive = false
    private var webViewPaused = false
    private var webViewHidden = false
    private var pendingPause: Runnable? = null

    val isWebViewPaused: Boolean get() = webViewPaused
    val isWebViewHidden: Boolean get() = webViewHidden
    val isScreensaverActive: Boolean get() = screensaverActive

    fun onForeground() {
        if (destroyed) return
        foreground = true
        if (screensaverActive) return
        cancelPendingPause()
        if (webViewHidden) {
            webViewHidden = false
            showWebView()
        }
        if (webViewPaused) {
            webViewPaused = false
            resumeWebView()
        }
    }

    fun onScreensaverChanged(
        active: Boolean,
        reason: ScreensaverExitReason = ScreensaverExitReason.NONE,
    ) {
        if (destroyed) return
        screensaverActive = active
        if (active) {
            if (webViewPaused) {
                if (!webViewHidden) {
                    webViewHidden = true
                    hideWebView()
                }
                return
            }
            scheduleHibernateIfNeeded()
        } else {
            if (webViewHidden) {
                webViewHidden = false
                showWebView()
            }
            val leavingForeground = reason == ScreensaverExitReason.ACTIVITY_PAUSED ||
                reason == ScreensaverExitReason.APP_SWITCHED ||
                reason == ScreensaverExitReason.ACTIVITY_DESTROYED
            if (foreground && !leavingForeground) {
                cancelPendingPause()
                if (webViewPaused) {
                    webViewPaused = false
                    resumeWebView()
                }
            }
        }
    }

    fun onStop(isChangingConfigurations: Boolean, isFinishing: Boolean) {
        if (destroyed) return
        foreground = false
        if (isChangingConfigurations || isFinishing) {
            cancelPendingPause()
            return
        }
        scheduleHibernateIfNeeded()
    }

    fun onTrimMemory(level: Int) {
        if (destroyed) return
        if (level == AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_LOW ||
            level == AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND
        ) {
            clearWebViewRamCache()
        }
    }

    fun onLowMemory() {
        if (destroyed) return
        clearWebViewRamCache()
    }

    fun onDestroy() {
        destroyed = true
        foreground = false
        screensaverActive = false
        cancelPendingPause()
        webViewPaused = false
        webViewHidden = false
    }

    private fun scheduleHibernateIfNeeded() {
        if (webViewPaused || pendingPause != null) return
        val task = Runnable {
            pendingPause = null
            if (!destroyed && (!foreground || screensaverActive) && !webViewPaused) {
                webViewPaused = true
                pauseWebView()
                if (screensaverActive && !webViewHidden) {
                    webViewHidden = true
                    hideWebView()
                }
            }
        }
        pendingPause = task
        scheduleDelayed(flushDelayMs, task)
    }

    private fun cancelPendingPause() {
        val pending = pendingPause ?: return
        pendingPause = null
        cancelScheduled(pending)
    }

    companion object {
        const val DEFAULT_VISIBILITY_FLUSH_DELAY_MS = 250L
    }
}

/**
 * Pure JVM-testable Activity & WebView reference cleaner invoked in [MainActivity.onDestroy]
 * after `super.onDestroy()` to eliminate Case A (`background_finish`) `Activities: 1, WebViews: 1` leaks.
 *
 * Root causes cleared:
 * 1. Upstream `tauri-plugin-notification` (`app.tauri.notification.NotificationPlugin.Companion.instance`)
 *    never clears its static singleton in `onDestroy()`, pinning the last destroyed `MainActivity`,
 *    its `RustWebView`, `PluginManager`, and all registered plugins permanently on the ART heap.
 * 2. `TauriActivity.pluginManager` retains its `plugins` map (`AppPlugin.webView`, `NotificationPlugin.webView`,
 *    etc.) and activity-result/permission callbacks across destroy.
 * 3. `WryActivity.mWebView` retains `RustWebView` on the dying Activity instance.
 * 4. `RustWebView` retains the `"ipc"` JavascriptInterface (`Ipc -> RustWebViewClient -> MainActivity`),
 *    listeners, and parent ViewGroup attachment until explicitly removed before `destroy()`.
 */
internal object ActivityLeakCleaner {
    private const val NOTIFICATION_PLUGIN_CLASS = "app.tauri.notification.NotificationPlugin"

    private fun readFieldRecursive(target: Any, fieldName: String): Any? {
        var cls: Class<*>? = target.javaClass
        while (cls != null && cls != Any::class.java) {
            try {
                val field = cls.getDeclaredField(fieldName)
                field.isAccessible = true
                return field.get(target)
            } catch (_: NoSuchFieldException) {
                cls = cls.superclass
            }
        }
        return null
    }

    private fun clearFieldRecursive(target: Any, fieldName: String): Boolean {
        var cls: Class<*>? = target.javaClass
        while (cls != null && cls != Any::class.java) {
            try {
                val field = cls.getDeclaredField(fieldName)
                field.isAccessible = true
                field.set(target, null)
                return true
            } catch (_: NoSuchFieldException) {
                cls = cls.superclass
            } catch (_: Throwable) {
                return false
            }
        }
        return false
    }

    /**
     * Clears `app.tauri.notification.NotificationPlugin.Companion.instance` ONLY if that static
     * singleton currently belongs to [activity] / [pluginManager], so a newly recreated `MainActivity`
     * is never clobbered by a late destroy.
     */
    fun clearTauriNotificationPluginIfOwned(
        activity: Any,
        pluginManager: Any?,
        classLoader: ClassLoader? = activity.javaClass.classLoader,
    ): Boolean = runCatching {
        val pluginClass = if (classLoader != null) {
            Class.forName(NOTIFICATION_PLUGIN_CLASS, false, classLoader)
        } else {
            Class.forName(NOTIFICATION_PLUGIN_CLASS)
        }
        clearNotificationPluginSingletonIfOwned(pluginClass, activity, pluginManager)
    }.getOrDefault(false)

    /** Pure JVM-testable core taking the target plugin class directly. */
    internal fun clearNotificationPluginSingletonIfOwned(
        pluginClass: Class<*>,
        activity: Any,
        pluginManager: Any?,
    ): Boolean = runCatching {
        val companion = runCatching {
            pluginClass.getField("Companion").get(null)
        }.getOrNull()
        val currentInstance = if (companion != null) {
            runCatching { companion.javaClass.getMethod("getInstance").invoke(companion) }.getOrNull()
        } else {
            null
        } ?: runCatching {
            pluginClass.getDeclaredField("instance").apply { isAccessible = true }.get(null)
        }.getOrNull() ?: return@runCatching false

        val ownedByActivity = readFieldRecursive(currentInstance, "activity") === activity
        val handle = readFieldRecursive(currentInstance, "handle")
        val ownedByManager = pluginManager != null && handle != null &&
            readFieldRecursive(handle, "manager") === pluginManager
        if (!ownedByActivity && !ownedByManager) {
            return@runCatching false
        }

        clearFieldRecursive(currentInstance, "webView")
        clearFieldRecursive(currentInstance, "handle")
        var cleared = false
        if (companion != null) {
            cleared = runCatching {
                companion.javaClass.getMethod("setInstance", pluginClass).invoke(companion, null)
                true
            }.getOrDefault(false)
        }
        if (!cleared) {
            cleared = runCatching {
                pluginClass.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
                true
            }.getOrDefault(false)
        }
        cleared
    }.getOrDefault(false)

    /**
     * Clears `PluginManager.plugins`, per-plugin `webView`/`listeners`/`handle` references, and
     * activity-result callbacks on the dying `MainActivity`'s `PluginManager`. Safe across rebuilds
     * because each recreated `TauriActivity` constructs a fresh `PluginManager(this)`.
     */
    fun clearPluginManagerReferences(pluginManager: Any?): Int {
        if (pluginManager == null) return 0
        var clearedPlugins = 0
        runCatching {
            val pluginsMap = readFieldRecursive(pluginManager, "plugins") as? MutableMap<*, *>
            if (pluginsMap != null) {
                for (handle in pluginsMap.values.toList()) {
                    if (handle == null) continue
                    val pluginInstance = readFieldRecursive(handle, "instance")
                    if (pluginInstance != null) {
                        clearFieldRecursive(pluginInstance, "webView")
                        (readFieldRecursive(pluginInstance, "listeners") as? MutableMap<*, *>)?.clear()
                        clearFieldRecursive(pluginInstance, "handle")
                    }
                    clearedPlugins++
                }
                pluginsMap.clear()
            }
            clearFieldRecursive(pluginManager, "requestPermissionsCallback")
            clearFieldRecursive(pluginManager, "startActivityForResultCallback")
            clearFieldRecursive(pluginManager, "startIntentSenderForResultCallback")
        }
        return clearedPlugins
    }

    /** Clears `WryActivity.mWebView` backing field on the dying Activity instance. */
    fun clearWryActivityWebViewField(activity: Any): Boolean =
        clearFieldRecursive(activity, "mWebView")

    /**
     * Builds a standalone [Runnable] that NEVER captures [MainActivity] (`this`) and cleanly
     * removes the `"ipc"` JavascriptInterface, listeners, clients, and parent attachment before
     * calling `WebView.destroy()`.
     */
    fun createDetachedWebViewDestroyRunnable(deadWebView: WebView): Runnable = Runnable {
        runCatching {
            (deadWebView.parent as? ViewGroup)?.removeView(deadWebView)
            runCatching { deadWebView.removeJavascriptInterface("ipc") }
            runCatching { deadWebView.setDownloadListener(null) }
            runCatching { deadWebView.setOnTouchListener(null) }
            runCatching { deadWebView.setOnKeyListener(null) }
            deadWebView.webViewClient = android.webkit.WebViewClient()
            deadWebView.webChromeClient = null
            deadWebView.stopLoading()
            deadWebView.onPause()
            deadWebView.clearHistory()
            deadWebView.clearCache(false)
            deadWebView.removeAllViews()
            deadWebView.destroy()
        }
    }
}

/**
 * Thin delegating [WebViewClient] wrapper around Tauri's `RustWebViewClient` that intercepts
 * [onRenderProcessGone] (API 26+) so `lmkd` killing `sandboxed_process0` on low-RAM Android
 * devices never triggers Chromium's fatal `SIGTRAP` and kills active battle foreground services.
 * All navigation/request callbacks delegate directly to [delegate], keeping `RustWebViewClient.currentUrl`
 * (read by wry's `Ipc`) 100% in sync.
 */
internal class RenderProcessGuardWebViewClient(
    private val delegate: WebViewClient,
    private val onRenderGone: (WebView, RenderProcessGoneDetail) -> Boolean,
) : WebViewClient() {
    override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest,
    ): WebResourceResponse? = delegate.shouldInterceptRequest(view, request)

    override fun shouldOverrideUrlLoading(
        view: WebView,
        request: WebResourceRequest,
    ): Boolean = delegate.shouldOverrideUrlLoading(view, request)

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        delegate.onPageStarted(view, url ?: "", favicon)
    }

    override fun onPageFinished(view: WebView, url: String?) {
        delegate.onPageFinished(view, url ?: "")
    }

    override fun onLoadResource(view: WebView, url: String?) {
        delegate.onLoadResource(view, url)
    }

    override fun onPageCommitVisible(view: WebView, url: String?) {
        delegate.onPageCommitVisible(view, url)
    }

    override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
    ) {
        delegate.onReceivedError(view, request, error)
    }

    override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
    ) {
        delegate.onReceivedHttpError(view, request, errorResponse)
    }

    override fun onReceivedSslError(
        view: WebView,
        handler: SslErrorHandler,
        error: SslError,
    ) {
        delegate.onReceivedSslError(view, handler, error)
    }

    override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        delegate.doUpdateVisitedHistory(view, url, isReload)
    }

    override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) {
        delegate.onScaleChanged(view, oldScale, newScale)
    }

    override fun onReceivedLoginRequest(view: WebView, realm: String, account: String?, args: String) {
        delegate.onReceivedLoginRequest(view, realm, account, args)
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean =
        onRenderGone(view, detail)
}

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var backPending = false
  private var backPressedCallback: OnBackPressedCallback? = null
  private val mainHandler = Handler(Looper.getMainLooper())
  private val webViewLifecycle = MainActivityWebViewLifecycle(
    scheduleDelayed = { delayMs, action -> mainHandler.postDelayed(action, delayMs) },
    cancelScheduled = { action -> mainHandler.removeCallbacks(action) },
    pauseWebView = { runCatching { appWebView?.onPause() } },
    resumeWebView = { runCatching { appWebView?.onResume() } },
    clearWebViewRamCache = { runCatching { appWebView?.clearCache(false) } },
    hideWebView = { runCatching { appWebView?.visibility = View.GONE } },
    showWebView = { runCatching { appWebView?.visibility = View.VISIBLE } },
  )
  private val screensaverStateListener: (Boolean, ScreensaverExitReason) -> Unit = { active, reason ->
    val apply = {
      webViewLifecycle.onScreensaverChanged(active, reason)
      BattleMemoryLifecycleRuntime.onScreensaverChanged(active, reason)
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      apply()
    } else {
      mainHandler.post(apply)
    }
  }

  fun avoidDisplayCutout(): Boolean = getSharedPreferences("fgaa-display", MODE_PRIVATE)
    .getBoolean("avoidCutout", false)

  fun setAvoidDisplayCutout(value: Boolean) {
    getSharedPreferences("fgaa-display", MODE_PRIVATE).edit().putBoolean("avoidCutout", value).apply()
    ViewCompat.requestApplyInsets(findViewById(android.R.id.content))
  }

  private fun installRenderProcessGuardIfNeeded(webView: WebView) {
    if (Build.VERSION.SDK_INT < 26) return
    val currentClient = runCatching { webView.webViewClient }.getOrNull() ?: return
    if (currentClient is RenderProcessGuardWebViewClient) return
    webView.webViewClient = RenderProcessGuardWebViewClient(currentClient) { deadView, detail ->
      BattleMemoryLifecycleRuntime.onRenderProcessGone(
        activity = this@MainActivity,
        webView = deadView,
        didCrash = detail.didCrash(),
        rendererPriorityAtExit = detail.rendererPriorityAtExit(),
      )
    }
    FgaaLog.i("Installed RenderProcessGuardWebViewClient wrapping ${currentClient.javaClass.simpleName}")
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    BattleMemoryLifecycleRuntime.onWebViewAttached(webView)
    // wry 0.53.5 calls activity.setWebView() BEFORE webview.setWebViewClient(RustWebViewClient)
    // and then calls activity.setContentView(webview). Schedule a posted fallback in addition to
    // wrapping synchronously in setContentView() so RustWebViewClient is always wrapped.
    mainHandler.post { appWebView?.let(::installRenderProcessGuardIfNeeded) }
  }

  override fun setContentView(view: View?) {
    super.setContentView(view)
    if (view is WebView) {
      appWebView = view
      installRenderProcessGuardIfNeeded(view)
      BattleMemoryLifecycleRuntime.onWebViewAttached(view)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    BattleMemoryLifecycleRuntime.onActivityCreated(this)
    ScreensaverRuntime.addStateListener(screensaverStateListener)
    ScreensaverRuntime.attachActivity(this) {
      val webView = appWebView
      if (webView != null && BattleMemoryLifecycleRuntime.shouldDispatchScreensaverWakeJs(webView.url)) {
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('fgaa-screensaver-wake'))",
          null,
        )
      }
    }
    if (Build.VERSION.SDK_INT >= 28) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= 30)
          WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        else WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    // Keep system bars safe; cutout padding is an optional persisted preference.
    // Immersive editors hide bars and share the same cutout preference.
    val content = findViewById<android.view.View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val types = WindowInsetsCompat.Type.systemBars() or
        (if (avoidDisplayCutout()) WindowInsetsCompat.Type.displayCutout() else 0)
      val safe = insets.getInsets(types)
      view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
      insets
    }
    ViewCompat.requestApplyInsets(content)
    val callback = object : OnBackPressedCallback(true) {
      private fun defaultBack() {
        isEnabled = false
        try { onBackPressedDispatcher.onBackPressed() } finally { isEnabled = true }
      }
      override fun handleOnBackPressed() {
        if (backPending) return
        val webView = appWebView
        if (webView == null) { defaultBack(); return }
        backPending = true
        // Reuse the current dialog/editor's Escape semantics, including nested steps.
        webView.evaluateJavascript("""
          (() => !(document.activeElement || document).dispatchEvent(
            new KeyboardEvent('keydown', {key:'Escape',code:'Escape',bubbles:true,cancelable:true})
          ))()
        """.trimIndent()) { consumed ->
          backPending = false
          if (!isFinishing && !isDestroyed && consumed != "true") defaultBack()
        }
      }
    }
    backPressedCallback = callback
    onBackPressedDispatcher.addCallback(this, callback)
  }

  override fun onStart() {
    super.onStart()
    webViewLifecycle.onForeground()
    BattleMemoryLifecycleRuntime.onActivityForeground(this)
  }

  override fun onResume() {
    super.onResume()
    appWebView?.let(::installRenderProcessGuardIfNeeded)
    webViewLifecycle.onForeground()
    BattleMemoryLifecycleRuntime.onActivityForeground(this)
    ScreensaverRuntime.onActivityResumed(this)
    LocalShizukuCapture.wakePumpIfActive()
    VirtualNativeCapture.wakePumpIfActive()
  }

  override fun onPause() {
    ScreensaverRuntime.onActivityPaused(this)
    super.onPause()
  }

  override fun onStop() {
    webViewLifecycle.onStop(
      isChangingConfigurations = isChangingConfigurations,
      isFinishing = isFinishing,
    )
    BattleMemoryLifecycleRuntime.onActivityStopped(
      activity = this,
      isChangingConfigurations = isChangingConfigurations,
      isFinishing = isFinishing,
    )
    super.onStop()
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    webViewLifecycle.onTrimMemory(level)
    NativeFgaBridge.onSystemTrimMemory(level)
  }

  @Suppress("OVERRIDE_DEPRECATION")
  override fun onLowMemory() {
    super.onLowMemory()
    webViewLifecycle.onLowMemory()
    NativeFgaBridge.onSystemLowMemory()
  }

  override fun onDestroy() {
    ScreensaverRuntime.removeStateListener(screensaverStateListener)
    backPressedCallback?.remove()
    backPressedCallback = null
    runCatching {
      findViewById<View>(android.R.id.content)?.let { content ->
        ViewCompat.setOnApplyWindowInsetsListener(content, null)
      }
    }
    webViewLifecycle.onDestroy()
    mainHandler.removeCallbacksAndMessages(null)
    ScreensaverRuntime.onActivityDestroyed(this)
    val deadWebView = appWebView
    appWebView = null
    BattleMemoryLifecycleRuntime.onActivityDestroyed(this, deadWebView)
    super.onDestroy()
    // Clear upstream static/plugin references (notably tauri-plugin-notification's Companion.instance)
    // and WryActivity.mWebView AFTER super.onDestroy() so MainActivity & RustWebView are collectible.
    val clearedNotif = ActivityLeakCleaner.clearTauriNotificationPluginIfOwned(this, pluginManager)
    val clearedPlugins = ActivityLeakCleaner.clearPluginManagerReferences(pluginManager)
    ActivityLeakCleaner.clearWryActivityWebViewField(this)
    FgaaLog.i(
      "MainActivity destroyed cleanup notificationPluginCleared=$clearedNotif pluginsCleared=$clearedPlugins hadWebView=${deadWebView != null}",
    )
    // Destroy the detached WebView on the next UI Looper turn AFTER WryActivity.onActivityDestroy()
    // has drained MainPipe::OnDestroy so Chromium's sandboxed_process0 can release resources cleanly.
    // Detach RustWebViewClient/RustWebChromeClient/ipc FIRST and never call loadUrl() after onDestroy()
    // so zero JNI callbacks fire into the already torn-down wry runtime.
    if (deadWebView != null) {
      Handler(Looper.getMainLooper()).post(
        ActivityLeakCleaner.createDetachedWebViewDestroyRunnable(deadWebView),
      )
    }
  }
}
