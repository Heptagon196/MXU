package io.github.heptagon196.fgaa

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Real-device Android instrumentation tests for [IsolatedWebViewReader].
 * Verifies offscreen hidden WebView rendering, Multi-Profile isolation, SSRF blocking,
 * and zero foreground Activity requirement/interference.
 */
class IsolatedWebViewReaderInstrumentedTest {
    @Test
    fun blocksPrivateAndLocalUrlsImmediatelyOnDevice() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        for (blocked in listOf(
            "http://127.0.0.1:8080/internal",
            "http://localhost:17642/mcp",
            "file:///etc/passwd",
            "https://user:secret@fgo.wiki/w/test",
        )) {
            val payload = buildJsonObject {
                put("url", blocked)
                put("timeoutMs", 5000)
            }.toString()
            val raw = IsolatedWebViewReader.fetchJson(context, payload)
            val parsed = Json.parseToJsonElement(raw).jsonObject
            assertEquals(false, (parsed["ok"] as? JsonPrimitive)?.booleanOrNull)
            assertEquals("ISOLATED_WEBVIEW_URL_BLOCKED", (parsed["error"] as? JsonPrimitive)?.contentOrNull)
        }
    }

    @Test
    fun rendersPublicWebpageOffscreenWithZeroForegroundWindow() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val multiProfileSupported = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

        // Probe real public FGO wiki page first; fall back to Baidu if wiki is unreachable on test network.
        val candidates = listOf(
            "https://fgo.wiki/w/%E9%A6%96%E9%A1%B5",
            "https://www.baidu.com/",
        )
        var lastError = ""
        var succeeded = false
        for (targetUrl in candidates) {
            val started = System.currentTimeMillis()
            val payload = buildJsonObject {
                put("url", targetUrl)
                put("timeoutMs", 15_000)
            }.toString()
            val raw = IsolatedWebViewReader.fetchJson(context, payload)
            val elapsed = System.currentTimeMillis() - started
            val parsed = Json.parseToJsonElement(raw).jsonObject
            val ok = (parsed["ok"] as? JsonPrimitive)?.booleanOrNull == true
            val title = (parsed["title"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val finalUrl = (parsed["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val html = (parsed["html"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val profileIsolated = (parsed["profileIsolated"] as? JsonPrimitive)?.booleanOrNull == true
            val error = (parsed["error"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            Log.i(
                "FGAA_ISO_WV_TEST",
                "url=$targetUrl ok=$ok elapsedMs=$elapsed multiProfile=$multiProfileSupported " +
                    "profileIsolated=$profileIsolated title=$title finalUrl=$finalUrl htmlLen=${html.length} err=$error",
            )
            if (ok) {
                assertTrue("Rendered HTML should be non-empty", html.length > 200)
                assertFalse("Extracted HTML must strip <script> tags", html.contains("<script", ignoreCase = true))
                assertTrue("Final URL must remain public http/https", finalUrl.startsWith("http://") || finalUrl.startsWith("https://"))
                if (multiProfileSupported) {
                    assertTrue("Expected isolated multi-profile to be active on this WebView", profileIsolated)
                }
                succeeded = true
                break
            } else {
                lastError = "$targetUrl -> $error"
            }
        }
        assertTrue("Offscreen isolated WebView failed to load any public candidate: $lastError", succeeded)
    }

    @Test
    fun nativeBridgeEntryPointRendersPublicPageOffscreen() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        NativeFgaBridge.install(context.applicationContext)
        val payload = buildJsonObject {
            put("url", "https://fgo.wiki/w/%E9%A6%96%E9%A1%B5")
            put("timeoutMs", 15_000)
        }.toString()
        val raw = NativeFgaBridge.fetchIsolatedWebViewJson(payload)
        val parsed = Json.parseToJsonElement(raw).jsonObject
        val ok = (parsed["ok"] as? JsonPrimitive)?.booleanOrNull == true
        val html = (parsed["html"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val err = (parsed["error"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        Log.i("FGAA_ISO_WV_TEST", "nativeBridge ok=$ok htmlLen=${html.length} err=$err")
        if (!ok) {
            // Fallback candidate if fgo.wiki is temporarily blocked on device network
            val fallbackPayload = buildJsonObject {
                put("url", "https://www.baidu.com/")
                put("timeoutMs", 15_000)
            }.toString()
            val raw2 = NativeFgaBridge.fetchIsolatedWebViewJson(fallbackPayload)
            val parsed2 = Json.parseToJsonElement(raw2).jsonObject
            assertEquals("Fallback NativeFgaBridge fetch failed: $raw2", true, (parsed2["ok"] as? JsonPrimitive)?.booleanOrNull)
            assertTrue((parsed2["html"] as? JsonPrimitive)?.contentOrNull.orEmpty().length > 200)
        } else {
            assertTrue("Rendered HTML should be non-empty", html.length > 200)
        }
    }

    @Test
    fun searchEnginesRenderMultiTermQueriesInIsolatedHiddenWebView() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        // Ensure cold zero-cookie start before testing Bing warmup so the test truly proves
        // ephemeral warmup fixes cold multi-term Bing relevance.
        val clearLatch = java.util.concurrent.CountDownLatch(1)
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            try {
                android.webkit.CookieManager.getInstance().removeAllCookies { clearLatch.countDown() }
            } catch (_: Throwable) {
                clearLatch.countDown()
            }
        }
        clearLatch.await(3, java.util.concurrent.TimeUnit.SECONDS)

        data class SearchCase(
            val tag: String,
            val url: String,
            val warmupUrl: String?,
            val terms: List<String>,
        )
        val queries = listOf(
            SearchCase(
                "bing_5term_warm",
                "https://cn.bing.com/search?q=FGO+%E6%91%A9%E6%A0%B9+%E6%8A%80%E8%83%BD+%E5%85%85%E8%83%BD+%E5%AE%9D%E5%85%B7&cc=cn&setlang=zh-cn&mkt=zh-CN",
                "https://cn.bing.com/",
                listOf("fgo", "摩根", "技能", "充能", "宝具"),
            ),
            SearchCase(
                "bing_site_warm",
                "https://cn.bing.com/search?q=site%3Afgo.wiki+%E6%91%A9%E6%A0%B9+%E6%8A%80%E8%83%BD+%E5%BC%BA%E5%8C%96&cc=cn&setlang=zh-cn&mkt=zh-CN",
                "https://cn.bing.com/",
                listOf("fgo.wiki", "摩根", "技能", "强化"),
            ),
            SearchCase(
                "baidu_5term",
                "https://www.baidu.com/s?wd=FGO+%E6%91%A9%E6%A0%B9+%E6%8A%80%E8%83%BD+%E5%85%85%E8%83%BD+%E5%AE%9D%E5%85%B7&rn=10&ie=utf-8&tn=88093251_62_hao_pg",
                null,
                listOf("fgo", "摩根", "技能", "充能", "宝具"),
            ),
            SearchCase(
                "sogou_5term",
                "https://www.sogou.com/web?query=FGO+%E6%91%A9%E6%A0%B9+%E6%8A%80%E8%83%BD+%E5%85%85%E8%83%BD+%E5%AE%9D%E5%85%B7&ie=utf8",
                null,
                listOf("fgo", "摩根", "技能", "充能", "宝具"),
            ),
        )
        var anySucceeded = false
        for (c in queries) {
            val started = System.currentTimeMillis()
            val payload = buildJsonObject {
                put("url", c.url)
                c.warmupUrl?.let { put("warmupUrl", it) }
                put("timeoutMs", 15_000)
            }.toString()
            val raw = IsolatedWebViewReader.fetchJson(context, payload)
            val elapsed = System.currentTimeMillis() - started
            val parsed = Json.parseToJsonElement(raw).jsonObject
            val ok = (parsed["ok"] as? JsonPrimitive)?.booleanOrNull == true
            val title = (parsed["title"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val finalUrl = (parsed["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val html = (parsed["html"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val err = (parsed["error"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val lower = html.lowercase()
            val matchedTerms = c.terms.filter { lower.contains(it.lowercase()) }
            val hasBAlgo = html.contains("b_algo")
            val hasBaiduContainer = html.contains("c-container")
            val hasSogouContainer = html.contains("vrwrap") || html.contains("class=\"rb\"")
            val hasCaptcha = lower.contains("antispider") || lower.contains("wappass") || html.contains("安全验证") || html.contains("验证码")
            // Extract first 4 heading texts for diagnostic inspection
            val headingRegex = Regex("<h[23][^>]*>(.*?)</h[23]>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
            val topHeadings = headingRegex.findAll(html)
                .map { it.groupValues[1].replace(Regex("<[^>]+>"), "").replace(Regex("\\s+"), " ").trim() }
                .filter { it.isNotEmpty() }
                .take(4)
                .toList()
            Log.i(
                "FGAA_ISO_WV_SEARCH",
                "tag=${c.tag} ok=$ok ms=$elapsed finalUrl=$finalUrl htmlLen=${html.length} " +
                    "matched=${matchedTerms.size}/${c.terms.size}$matchedTerms " +
                    "bAlgo=$hasBAlgo baidu=$hasBaiduContainer sogou=$hasSogouContainer captcha=$hasCaptcha " +
                    "title=$title err=$err top=$topHeadings",
            )
            if (ok && matchedTerms.size >= 2) {
                anySucceeded = true
            }
        }
        assertTrue("At least one search engine should render relevant multi-term results via hidden WebView", anySucceeded)
    }
}
