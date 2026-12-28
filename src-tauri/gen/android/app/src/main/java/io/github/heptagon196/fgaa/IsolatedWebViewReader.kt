package io.github.heptagon196.fgaa

import android.content.Context
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.random.Random
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Independent, offscreen, hidden Android WebView reader for `fgaa_web_tools`.
 *
 * Isolation & foreground non-interference guarantees:
 * - Instantiated against `applicationContext` and NEVER attached to `MainActivity` or any window.
 * - Zero `addJavascriptInterface` bridges (no Tauri IPC, no game input, no native privileges).
 * - Uses a persistent, dedicated `androidx.webkit` Multi-Profile (never the foreground profile) so
 *   anonymous engine cookies/cache survive between searches like a normal browser; when
 *   Multi-Profile is unavailable, disables DOM storage and third-party cookies without touching the
 *   default profile's cookies.
 * - Silently cancels all JS dialogs, popups, downloads, fullscreen views, permission prompts, and
 *   media autoplay so foreground UI is never interrupted.
 * - Enforces strict SSRF / private-network / local-file / credential blocking on both navigation
 *   and background resource/DNS resolution (`shouldInterceptRequest`).
 */
object IsolatedWebViewReader {
    private const val WEB_USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    private const val DEFAULT_TIMEOUT_MS = 10_000L
    private const val MIN_TIMEOUT_MS = 2_000L
    private const val MAX_TIMEOUT_MS = 20_000L
    private const val WARMUP_SETTLE_MIN_MS = 1_200L
    private const val WARMUP_SETTLE_JITTER_MS = 1_800L
    private const val WARMUP_CAP_MS = 4_800L
    private const val INITIAL_SETTLE_DELAY_MS = 350L
    private const val HYDRATION_RETRY_DELAY_MS = 400L
    private const val MAX_HYDRATION_RETRIES = 8
    private const val MIN_HYDRATED_TEXT_LEN = 80
    private const val MAX_EXTRACTED_HTML_CHARS = 350_000
    private const val DNS_CACHE_TTL_MS = 60_000L
    private const val MAX_DNS_CACHE_ENTRIES = 256
    private const val ISOLATED_PROFILE_NAME = "fgaa_iso_wv_public_v1"

    private val concurrencyGate = Semaphore(1, true)
    private val dnsValidationCache = ConcurrentHashMap<String, Pair<Long, Boolean>>()

    internal const val READ_ONLY_EXTRACT_JS: String = """(function(){
  try {
    var esc = function(s){
      return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    };
    var metaTags = '';
    if (document.head) {
      var metas = document.head.querySelectorAll('meta[property],meta[name]');
      for (var i = 0; i < metas.length; i++) {
        var m = metas[i];
        var key = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
        var content = m.getAttribute('content') || '';
        if (content && (key === 'article:published_time' || key === 'og:updated_time' || key === 'publishdate' || key === 'pubdate' || key === 'date')) {
          metaTags += '<meta name="' + esc(key) + '" content="' + esc(content) + '">';
        }
      }
    }
    var host = String(window.location.hostname || '').toLowerCase();
    var isSearchHost = host.indexOf('bing.com') !== -1 || host.indexOf('baidu.com') !== -1;
    var rootEl = null;
    if (host.indexOf('bing.com') !== -1) {
      rootEl = document.querySelector('#b_results');
    } else if (host.indexOf('baidu.com') !== -1) {
      rootEl = document.querySelector('#content_left');
    }
    var useOuter = !!rootEl;
    var target = rootEl || document.body;
    var clone = target ? target.cloneNode(true) : null;
    if (clone) {
      clone.querySelectorAll('script,style,noscript,iframe,svg,canvas').forEach(function(n){ n.remove(); });
    }
    var textLen = clone ? (clone.innerText || clone.textContent || '').trim().length : 0;
    var html = clone ? (useOuter ? clone.outerHTML : clone.innerHTML) : '';
    if (html.length > 350000) { html = html.slice(0, 350000); }
    var title = String(document.title || '');
    var needsWait = (isSearchHost && !rootEl) || textLen < 80;
    return {
      ok: true,
      title: title,
      url: String(window.location.href || ''),
      textLen: textLen,
      needsWait: needsWait,
      html: '<!DOCTYPE html><html><head>' + metaTags + '<title>' + esc(title) + '</title></head><body>' + html + '</body></html>'
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
})();"""

    /** Parse `cookies` payload entries (`[[name, value], ...]`), rejecting unsafe cookie syntax. */
    internal fun parsePayloadCookies(raw: JsonArray?): List<Pair<String, String>> {
        if (raw == null) return emptyList()
        return raw.mapNotNull { element ->
            val pair = element as? JsonArray ?: return@mapNotNull null
            val name = (pair.getOrNull(0) as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            if (name.isEmpty()) return@mapNotNull null
            if (name.any { it == ';' || it == '=' || it == '\n' || it == '\r' }) return@mapNotNull null
            val value = (pair.getOrNull(1) as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (value.any { it == ';' || it == '\n' || it == '\r' }) return@mapNotNull null
            name to value
        }
    }

    /** Build the JS snippet that seeds engine cookies on the matching host before navigation. */
    internal fun buildCookieBootstrapScript(
        cookies: List<Pair<String, String>>,
        domain: String?,
    ): String {
        if (cookies.isEmpty() || domain.isNullOrBlank()) return ""
        if (!domain.all { it.isLetterOrDigit() || it == '.' || it == '-' }) return ""
        val domainLiteral = JsonPrimitive(domain).toString()
        val setters = buildString {
            for ((name, value) in cookies) {
                append("document.cookie=")
                append(JsonPrimitive(name).toString())
                append("+'='+")
                append(JsonPrimitive(value).toString())
                append("+'; path=/; domain=.'+")
                append(domainLiteral)
                append(';')
            }
        }
        return "(function(){try{var h=String(location.hostname||'').toLowerCase();var d=$domainLiteral;" +
            "if(!(h===d||h.endsWith('.'+d)))return;$setters}catch(_){}})();"
    }

    /**
     * Build the JS that navigates from the warmup homepage to the target results page.
     *
     * Bing searches submit the homepage's real search form (typing + submit) instead of
     * `location.assign(searchUrl)`; Bing's risk control degrades scripted direct-URL navigations
     * into single-keyword SERPs. Non-Bing targets (or any failure) fall back to plain navigation.
     */
    internal fun buildWarmupNavigationScript(targetUrl: String): String {
        val encodedTarget = JsonPrimitive(targetUrl).toString()
        val fallback = "window.location.assign($encodedTarget);"
        val hostPath = parseHostAndPath(targetUrl) ?: return fallback
        val (host, path) = hostPath
        val isBingSearch =
            (host == "bing.com" || host.endsWith(".bing.com")) && path.startsWith("/search")
        if (!isBingSearch) return fallback
        val query = queryParameter(targetUrl, "q")?.takeIf { it.isNotBlank() } ?: return fallback
        val queryLiteral = JsonPrimitive(query).toString()
        return buildString {
            append("(function(){try{")
            append("var q=").append(queryLiteral).append(';')
            append("var input=document.getElementById('sb_form_q')||document.querySelector('input[name=\"q\"]');")
            append("var form=document.getElementById('sb_form')||(input?input.form:null);")
            append("if(input&&form){input.focus();input.value=q;")
            append("try{input.dispatchEvent(new Event('input',{bubbles:true}));}catch(_){}")
            append("try{input.dispatchEvent(new Event('change',{bubbles:true}));}catch(_){}")
            append("var btn=document.getElementById('sb_form_go');")
            append("if(btn&&typeof btn.click==='function'){btn.click();}")
            append("else if(typeof form.requestSubmit==='function'){form.requestSubmit();}")
            append("else{form.submit();}return;}")
            append("}catch(_){}")
            append(fallback)
            append("})();")
        }
    }

    private fun parseHostAndPath(rawUrl: String): Pair<String, String>? {
        val schemeIdx = rawUrl.indexOf("://")
        if (schemeIdx < 0) return null
        val rest = rawUrl.substring(schemeIdx + 3)
        val pathIdx = rest.indexOf('/')
        val authority = if (pathIdx >= 0) rest.substring(0, pathIdx) else rest
        val host = authority.substringAfterLast('@').substringBefore(':').lowercase()
        if (host.isEmpty()) return null
        val path = if (pathIdx >= 0) {
            rest.substring(pathIdx).substringBefore('?').substringBefore('#')
        } else {
            ""
        }
        return host to path
    }

    private fun queryParameter(rawUrl: String, name: String): String? {
        val qIdx = rawUrl.indexOf('?')
        if (qIdx < 0) return null
        val query = rawUrl.substring(qIdx + 1).substringBefore('#')
        for (pair in query.split('&')) {
            val eq = pair.indexOf('=')
            val key = if (eq >= 0) pair.substring(0, eq) else pair
            if (key == name) {
                val value = if (eq >= 0) pair.substring(eq + 1) else ""
                return decodeQueryComponent(value)
            }
        }
        return null
    }

    private fun decodeQueryComponent(raw: String): String {
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < raw.length) {
            val c = raw[i]
            if (c == '+') {
                out.write(' '.code)
                i += 1
            } else if (c == '%' && i + 2 < raw.length) {
                val decoded = raw.substring(i + 1, i + 3).toIntOrNull(16)
                if (decoded != null) {
                    out.write(decoded)
                    i += 3
                } else {
                    out.write(c.code)
                    i += 1
                }
            } else {
                out.write(c.toString().toByteArray(Charsets.UTF_8))
                i += 1
            }
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    internal fun validatePublicWebUrlSyntax(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!uri.rawUserInfo.isNullOrEmpty()) return false
        val rawHost = uri.host?.trim()?.trim('[', ']') ?: return false
        if (rawHost.isEmpty()) return false
        val lowerHost = rawHost.lowercase()
        if (lowerHost == "localhost" ||
            lowerHost.endsWith(".localhost") ||
            lowerHost.endsWith(".local") ||
            lowerHost.endsWith(".internal") ||
            lowerHost == "ip6-localhost" ||
            lowerHost == "metadata.google.internal"
        ) {
            return false
        }
        if (isIpLiteral(lowerHost)) {
            val addr = try {
                InetAddress.getByName(lowerHost)
            } catch (_: Exception) {
                return false
            }
            if (isDisallowedAddress(addr)) return false
        }
        return true
    }

    internal fun isIpLiteral(host: String): Boolean {
        if (host.contains(':')) return true
        val parts = host.split('.')
        if (parts.size != 4) return false
        return parts.all { part ->
            part.isNotEmpty() && part.length <= 3 && part.all { it.isDigit() } && (part.toIntOrNull() ?: -1) in 0..255
        }
    }

    internal fun isDisallowedAddress(addr: InetAddress): Boolean {
        return when (addr) {
            is Inet4Address -> isDisallowedIpv4Bytes(addr.address)
            is Inet6Address -> isDisallowedIpv6Bytes(addr.address)
            else -> true
        }
    }

    internal fun isDisallowedIpv4Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 4) return true
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        val b2 = bytes[2].toInt() and 0xFF
        val b3 = bytes[3].toInt() and 0xFF
        // 0.0.0.0/8 (unspecified / current network)
        if (b0 == 0) return true
        // 10.0.0.0/8 (private)
        if (b0 == 10) return true
        // 100.64.0.0/10 (CGNAT)
        if (b0 == 100 && (b1 and 0b1100_0000) == 64) return true
        // 127.0.0.0/8 (loopback)
        if (b0 == 127) return true
        // 169.254.0.0/16 (link-local)
        if (b0 == 169 && b1 == 254) return true
        // 172.16.0.0/12 (private)
        if (b0 == 172 && b1 in 16..31) return true
        // 192.0.2.0/24 (TEST-NET-1 documentation)
        if (b0 == 192 && b1 == 0 && b2 == 2) return true
        // 192.168.0.0/16 (private)
        if (b0 == 192 && b1 == 168) return true
        // 198.18.0.0/15 (benchmark)
        if (b0 == 198 && (b1 == 18 || b1 == 19)) return true
        // 198.51.100.0/24 (TEST-NET-2 documentation)
        if (b0 == 198 && b1 == 51 && b2 == 100) return true
        // 203.0.113.0/24 (TEST-NET-3 documentation)
        if (b0 == 203 && b1 == 0 && b2 == 113) return true
        // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast 255.255.255.255)
        if (b0 >= 224) return true
        if (b0 == 255 && b1 == 255 && b2 == 255 && b3 == 255) return true
        return false
    }

    internal fun isDisallowedIpv6Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 16) return true
        // IPv4-mapped ::ffff:a.b.c.d
        val isIpv4Mapped = (0 until 10).all { bytes[it].toInt() == 0 } &&
            (bytes[10].toInt() and 0xFF) == 0xFF &&
            (bytes[11].toInt() and 0xFF) == 0xFF
        if (isIpv4Mapped) {
            return isDisallowedIpv4Bytes(bytes.copyOfRange(12, 16))
        }
        val allZero = bytes.all { it.toInt() == 0 }
        if (allZero) return true
        val isLoopback = (0 until 15).all { bytes[it].toInt() == 0 } && (bytes[15].toInt() and 0xFF) == 1
        if (isLoopback) return true
        val seg0 = ((bytes[0].toInt() and 0xFF) shl 8) or (bytes[1].toInt() and 0xFF)
        // Multicast ff00::/8
        if ((seg0 and 0xFF00) == 0xFF00) return true
        // Unique local fc00::/7
        if ((seg0 and 0xFE00) == 0xFC00) return true
        // Link-local fe80::/10
        if ((seg0 and 0xFFC0) == 0xFE80) return true
        return false
    }

    internal fun validatePublicWebUrlWithDns(rawUrl: String): Boolean {
        if (!validatePublicWebUrlSyntax(rawUrl)) return false
        val uri = try {
            URI(rawUrl.trim())
        } catch (_: Exception) {
            return false
        }
        val host = uri.host?.trim()?.trim('[', ']')?.lowercase() ?: return false
        val now = System.currentTimeMillis()
        dnsValidationCache[host]?.let { (expiresAt, allowed) ->
            if (expiresAt > now) return allowed
        }
        val allowed = try {
            val addrs = InetAddress.getAllByName(host)
            addrs.isNotEmpty() && addrs.none { isDisallowedAddress(it) }
        } catch (_: Exception) {
            false
        }
        if (dnsValidationCache.size >= MAX_DNS_CACHE_ENTRIES) {
            dnsValidationCache.clear()
        }
        dnsValidationCache[host] = (now + DNS_CACHE_TTL_MS) to allowed
        return allowed
    }

    internal fun parseEvaluateJavascriptPayload(raw: String?): JsonObject? {
        if (raw.isNullOrBlank() || raw == "null") return null
        return try {
            when (val elem = Json.parseToJsonElement(raw)) {
                is JsonObject -> elem
                is JsonPrimitive -> {
                    val inner = if (elem.isString) elem.contentOrNull else null
                    if (inner.isNullOrBlank() || inner == "null") null else Json.parseToJsonElement(inner).jsonObject
                }
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }

    internal fun buildResultJson(
        ok: Boolean,
        title: String = "",
        url: String = "",
        html: String = "",
        error: String = "",
        profileIsolated: Boolean = false,
    ): String {
        return buildJsonObject {
            put("ok", ok)
            if (ok) {
                put("title", title)
                put("url", url)
                put("html", html)
                put("profileIsolated", profileIsolated)
            } else {
                put("error", error.ifBlank { "ISOLATED_WEBVIEW_FAILED" })
            }
        }.toString()
    }

    fun fetchJson(context: Context, payloadJson: String): String {
        val parsed = try {
            Json.parseToJsonElement(payloadJson).jsonObject
        } catch (e: Exception) {
            return buildResultJson(ok = false, error = "INVALID_PAYLOAD: ${e.message}")
        }
        val url = (parsed["url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val rawWarmup = (parsed["warmupUrl"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val warmupUrl = if (rawWarmup.isNotEmpty()) {
            if (!validatePublicWebUrlSyntax(rawWarmup)) {
                return buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_WARMUP_URL_BLOCKED")
            }
            rawWarmup
        } else {
            null
        }
        val timeoutMs = ((parsed["timeoutMs"] as? JsonPrimitive)?.longOrNull ?: DEFAULT_TIMEOUT_MS)
            .coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
        val cookieDomain = (parsed["cookieDomain"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val safeCookieDomain = cookieDomain.takeIf { it.isNotEmpty() && it.all { ch -> ch.isLetterOrDigit() || ch == '.' || ch == '-' } }
        val cookies = parsePayloadCookies(parsed["cookies"] as? JsonArray)
        if (!validatePublicWebUrlSyntax(url)) {
            return buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_URL_BLOCKED")
        }
        return fetch(context.applicationContext, url, timeoutMs, warmupUrl, cookies, safeCookieDomain)
    }

    private fun fetch(
        appContext: Context,
        targetUrl: String,
        timeoutMs: Long,
        warmupUrl: String? = null,
        cookies: List<Pair<String, String>> = emptyList(),
        cookieDomain: String? = null,
    ): String {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_MUST_NOT_BLOCK_MAIN_THREAD")
        }
        if (!concurrencyGate.tryAcquire(timeoutMs, TimeUnit.MILLISECONDS)) {
            return buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_BUSY_TIMEOUT")
        }

        val mainHandler = Handler(Looper.getMainLooper())
        val doneLatch = CountDownLatch(1)
        val finished = AtomicBoolean(false)
        val inWarmup = AtomicBoolean(warmupUrl != null)
        val resultRef = AtomicReference<String?>(null)
        val webViewRef = AtomicReference<WebView?>(null)
        val pendingTaskRef = AtomicReference<Runnable?>(null)
        val warmupTaskRef = AtomicReference<Runnable?>(null)
        val softDeadlineTaskRef = AtomicReference<Runnable?>(null)
        val cookieBootstrapScript = buildCookieBootstrapScript(cookies, cookieDomain)

        fun complete(json: String) {
            if (finished.compareAndSet(false, true)) {
                resultRef.set(json)
                doneLatch.countDown()
            }
        }

        fun blockedResponse(): WebResourceResponse = WebResourceResponse(
            "text/plain",
            "utf-8",
            403,
            "Blocked",
            emptyMap(),
            ByteArrayInputStream(ByteArray(0)),
        )

        try {
            mainHandler.post {
                if (finished.get()) return@post
                try {
                    val webView = WebView(appContext)
                    webViewRef.set(webView)
                    webView.visibility = View.INVISIBLE

                    var usedMultiProfile = false
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        try {
                            // Persistent dedicated profile (never the foreground Tauri profile): keeps
                            // anonymous engine cookies/cache between searches while isolating the user's
                            // real browsing state.
                            WebViewCompat.setProfile(webView, ISOLATED_PROFILE_NAME)
                            usedMultiProfile = true
                        } catch (_: Throwable) {
                            usedMultiProfile = false
                        }
                    }

                    val settings = webView.settings
                    settings.javaScriptEnabled = true
                    // Only enable DOM storage when backed by an isolated profile so we never
                    // share or pollute the foreground Tauri WebView's default profile storage.
                    settings.domStorageEnabled = usedMultiProfile
                    @Suppress("DEPRECATION")
                    settings.databaseEnabled = false
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    @Suppress("DEPRECATION")
                    settings.allowFileAccessFromFileURLs = false
                    @Suppress("DEPRECATION")
                    settings.allowUniversalAccessFromFileURLs = false
                    settings.javaScriptCanOpenWindowsAutomatically = false
                    settings.setSupportMultipleWindows(false)
                    settings.mediaPlaybackRequiresUserGesture = true
                    // Behave like a normal browsing context (images + cache on) within the isolated
                    // profile; images-off/no-cache is a strong automation fingerprint.
                    settings.loadsImagesAutomatically = true
                    settings.cacheMode = WebSettings.LOAD_DEFAULT
                    settings.userAgentString = WEB_USER_AGENT
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        settings.safeBrowsingEnabled = true
                    }
                    try {
                        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
                    } catch (_: Throwable) {
                        // Ignore if CookieManager is unavailable on minimal WebView builds.
                    }

                    // Reject downloads silently so no foreground download notification or prompt appears.
                    webView.setDownloadListener { _, _, _, _, _ -> }

                    // Lay out offscreen without attaching to any Activity or Window.
                    val widthSpec = View.MeasureSpec.makeMeasureSpec(1280, View.MeasureSpec.EXACTLY)
                    val heightSpec = View.MeasureSpec.makeMeasureSpec(720, View.MeasureSpec.EXACTLY)
                    webView.measure(widthSpec, heightSpec)
                    webView.layout(0, 0, 1280, 720)

                    // Silence all JS dialogs, popups, permissions, and fullscreen requests.
                    webView.webChromeClient = object : WebChromeClient() {
                        override fun onJsAlert(
                            view: WebView?,
                            url: String?,
                            message: String?,
                            result: JsResult?,
                        ): Boolean {
                            result?.cancel()
                            return true
                        }

                        override fun onJsConfirm(
                            view: WebView?,
                            url: String?,
                            message: String?,
                            result: JsResult?,
                        ): Boolean {
                            result?.cancel()
                            return true
                        }

                        override fun onJsPrompt(
                            view: WebView?,
                            url: String?,
                            message: String?,
                            defaultValue: String?,
                            result: JsPromptResult?,
                        ): Boolean {
                            result?.cancel()
                            return true
                        }

                        override fun onJsBeforeUnload(
                            view: WebView?,
                            url: String?,
                            message: String?,
                            result: JsResult?,
                        ): Boolean {
                            result?.cancel()
                            return true
                        }

                        override fun onCreateWindow(
                            view: WebView?,
                            isDialog: Boolean,
                            isUserGesture: Boolean,
                            resultMsg: android.os.Message?,
                        ): Boolean = false

                        override fun onPermissionRequest(request: PermissionRequest?) {
                            request?.deny()
                        }

                        override fun onGeolocationPermissionsShowPrompt(
                            origin: String?,
                            callback: GeolocationPermissions.Callback?,
                        ) {
                            callback?.invoke(origin, false, false)
                        }

                        override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                            callback?.onCustomViewHidden()
                        }
                    }

                    fun runExtraction(view: WebView, hydrationAttempts: Int) {
                        if (finished.get()) return
                        view.evaluateJavascript(READ_ONLY_EXTRACT_JS) { raw ->
                            if (finished.get()) return@evaluateJavascript
                            val payload = parseEvaluateJavascriptPayload(raw)
                            val ok = (payload?.get("ok") as? JsonPrimitive)?.booleanOrNull == true
                            if (payload == null || !ok) {
                                val err = (payload?.get("error") as? JsonPrimitive)?.contentOrNull
                                    ?.takeIf { it.isNotBlank() }
                                    ?: "ISOLATED_WEBVIEW_EXTRACT_EMPTY"
                                complete(buildResultJson(ok = false, error = err))
                                return@evaluateJavascript
                            }
                            val textLen = (payload["textLen"] as? JsonPrimitive)?.intOrNull ?: 0
                            val needsWait =
                                (payload["needsWait"] as? JsonPrimitive)?.booleanOrNull == true ||
                                    textLen < MIN_HYDRATED_TEXT_LEN
                            if (needsWait && hydrationAttempts < MAX_HYDRATION_RETRIES) {
                                val retryTask = Runnable {
                                    if (!finished.get()) {
                                        runExtraction(view, hydrationAttempts + 1)
                                    }
                                }
                                pendingTaskRef.set(retryTask)
                                mainHandler.postDelayed(retryTask, HYDRATION_RETRY_DELAY_MS)
                                return@evaluateJavascript
                            }
                            val html = (payload["html"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                            if (html.isBlank()) {
                                complete(buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_EXTRACT_EMPTY"))
                                return@evaluateJavascript
                            }
                            val finalUrl = (payload["url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                            val safeFinalUrl =
                                if (validatePublicWebUrlSyntax(finalUrl)) finalUrl else targetUrl
                            val cappedHtml = if (html.length > MAX_EXTRACTED_HTML_CHARS + 512) {
                                html.substring(0, MAX_EXTRACTED_HTML_CHARS + 512)
                            } else {
                                html
                            }
                            complete(
                                buildResultJson(
                                    ok = true,
                                    title = (payload["title"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                                    url = safeFinalUrl,
                                    html = cappedHtml,
                                    profileIsolated = usedMultiProfile,
                                ),
                            )
                        }
                    }

                    fun navigateFromWarmup(view: WebView) {
                        if (finished.get()) return
                        if (!inWarmup.compareAndSet(true, false)) return
                        warmupTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                        val settleMs = WARMUP_SETTLE_MIN_MS + Random.nextLong(WARMUP_SETTLE_JITTER_MS + 1)
                        val navScript = cookieBootstrapScript + buildWarmupNavigationScript(targetUrl)
                        val navTask = Runnable {
                            if (finished.get()) return@Runnable
                            try {
                                view.evaluateJavascript(navScript, null)
                            } catch (_: Throwable) {
                                view.loadUrl(targetUrl)
                            }
                        }
                        pendingTaskRef.set(navTask)
                        mainHandler.postDelayed(navTask, settleMs)
                    }

                    webView.webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): Boolean {
                            val navUrl = request?.url?.toString() ?: return true
                            // Return true to CANCEL navigation if the target violates public URL rules.
                            return !validatePublicWebUrlSyntax(navUrl)
                        }

                        override fun shouldInterceptRequest(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): WebResourceResponse? {
                            val uri: Uri = request?.url ?: return blockedResponse()
                            val scheme = uri.scheme?.lowercase()
                            if (scheme == "data" || scheme == "blob") {
                                return if (request.isForMainFrame) blockedResponse() else null
                            }
                            val urlStr = uri.toString()
                            if (!validatePublicWebUrlWithDns(urlStr)) {
                                if (request.isForMainFrame) {
                                    complete(buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_SSRF_BLOCKED"))
                                }
                                return blockedResponse()
                            }
                            return null
                        }

                        override fun onPageStarted(
                            view: WebView?,
                            url: String?,
                            favicon: android.graphics.Bitmap?,
                        ) {
                            if (url != null && url != "about:blank" && !inWarmup.get()) {
                                pendingTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                            }
                        }

                        override fun onPageFinished(view: WebView?, url: String?) {
                            if (view == null || finished.get()) return
                            if (url == "about:blank") return
                            if (inWarmup.get()) {
                                navigateFromWarmup(view)
                                return
                            }
                            pendingTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                            val extractTask = Runnable {
                                if (!finished.get()) {
                                    runExtraction(view, 0)
                                }
                            }
                            pendingTaskRef.set(extractTask)
                            mainHandler.postDelayed(extractTask, INITIAL_SETTLE_DELAY_MS)
                        }

                        override fun onReceivedError(
                            view: WebView?,
                            request: WebResourceRequest?,
                            error: WebResourceError?,
                        ) {
                            if (request?.isForMainFrame == true) {
                                val desc = error?.description?.toString().orEmpty()
                                complete(
                                    buildResultJson(
                                        ok = false,
                                        error = "ISOLATED_WEBVIEW_LOAD_ERROR: $desc",
                                    ),
                                )
                            }
                        }

                        override fun onReceivedHttpError(
                            view: WebView?,
                            request: WebResourceRequest?,
                            errorResponse: WebResourceResponse?,
                        ) {
                            if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 200) >= 400) {
                                complete(
                                    buildResultJson(
                                        ok = false,
                                        error = "ISOLATED_WEBVIEW_HTTP_${errorResponse?.statusCode}",
                                    ),
                                )
                            }
                        }

                        override fun onReceivedSslError(
                            view: WebView?,
                            handler: SslErrorHandler?,
                            error: SslError?,
                        ) {
                            handler?.cancel()
                            complete(buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_SSL_ERROR"))
                        }

                        override fun onRenderProcessGone(
                            view: WebView?,
                            detail: RenderProcessGoneDetail?,
                        ): Boolean {
                            complete(buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_RENDERER_GONE"))
                            return true
                        }
                    }

                    if (warmupUrl != null) {
                        webView.loadUrl(warmupUrl)
                        val warmupCapTask = Runnable {
                            if (!finished.get() && inWarmup.get()) {
                                navigateFromWarmup(webView)
                            }
                        }
                        warmupTaskRef.set(warmupCapTask)
                        mainHandler.postDelayed(warmupCapTask, WARMUP_CAP_MS)
                    } else {
                        webView.loadUrl(targetUrl)
                    }

                    // Soft-deadline fallback: if a stalled third-party subresource delays
                    // `onPageFinished` even though the main DOM is already rendered, extract
                    // cleanly before the hard timeout fires.
                    val softDelayMs = (timeoutMs - 2_000L).coerceAtLeast(3_500L)
                    val softDeadlineTask = Runnable {
                        if (!finished.get() && !inWarmup.get()) {
                            runExtraction(webView, MAX_HYDRATION_RETRIES)
                        }
                    }
                    softDeadlineTaskRef.set(softDeadlineTask)
                    mainHandler.postDelayed(softDeadlineTask, softDelayMs)
                } catch (error: Throwable) {
                    complete(
                        buildResultJson(
                            ok = false,
                            error = "ISOLATED_WEBVIEW_INIT_FAILED: ${error.message ?: error.javaClass.simpleName}",
                        ),
                    )
                }
            }

            if (!doneLatch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
                complete(buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_TIMEOUT"))
            }
            return resultRef.get() ?: buildResultJson(ok = false, error = "ISOLATED_WEBVIEW_CLOSED")
        } finally {
            val cleanupLatch = CountDownLatch(1)
            mainHandler.post {
                try {
                    pendingTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                    warmupTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                    softDeadlineTaskRef.getAndSet(null)?.let { mainHandler.removeCallbacks(it) }
                    webViewRef.getAndSet(null)?.let { wv ->
                        try {
                            wv.stopLoading()
                            wv.webChromeClient = null
                            wv.webViewClient = WebViewClient()
                            wv.loadUrl("about:blank")
                            wv.clearHistory()
                            wv.removeAllViews()
                            // Keep the isolated profile's cookies/cache across searches (normal browser
                            // behaviour); only the per-session WebView instance is destroyed.
                            wv.destroy()
                        } catch (_: Throwable) {
                        }
                    }
                } finally {
                    cleanupLatch.countDown()
                }
            }
            cleanupLatch.await(2, TimeUnit.SECONDS)
            concurrencyGate.release()
        }
    }
}
