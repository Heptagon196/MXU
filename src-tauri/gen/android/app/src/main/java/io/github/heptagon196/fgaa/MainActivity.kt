package io.github.heptagon196.fgaa

import android.os.Bundle
import android.os.Build
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var backPending = false
  fun avoidDisplayCutout(): Boolean = getSharedPreferences("fgaa-display", MODE_PRIVATE)
    .getBoolean("avoidCutout", false)

  fun setAvoidDisplayCutout(value: Boolean) {
    getSharedPreferences("fgaa-display", MODE_PRIVATE).edit().putBoolean("avoidCutout", value).apply()
    ViewCompat.requestApplyInsets(findViewById(android.R.id.content))
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    ScreensaverRuntime.attachActivity(this) {
      appWebView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('fgaa-screensaver-wake'))",
        null,
      )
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
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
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
    })
  }

  override fun onResume() {
    super.onResume()
    ScreensaverRuntime.onActivityResumed(this)
  }

  override fun onPause() {
    ScreensaverRuntime.onActivityPaused(this)
    super.onPause()
  }

  override fun onDestroy() {
    ScreensaverRuntime.onActivityDestroyed(this)
    appWebView = null
    super.onDestroy()
  }
}
