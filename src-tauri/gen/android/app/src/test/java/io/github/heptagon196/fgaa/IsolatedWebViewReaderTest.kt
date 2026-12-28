package io.github.heptagon196.fgaa

import java.net.InetAddress
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IsolatedWebViewReaderTest {
    @Test
    fun urlSyntaxGuardBlocksPrivateHostsFilesCredentialsAndSchemes() {
        val blocked = listOf(
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "content://com.android.contacts/data",
            "https://user:secret@fgo.wiki/w/test",
            "http://localhost:17642/mcp",
            "http://sub.localhost/api",
            "http://router.local/admin",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://127.0.0.1:8080/internal",
            "http://10.0.0.5/internal",
            "http://172.16.0.1/internal",
            "http://192.168.1.1/router",
            "http://169.254.169.254/latest",
            "http://100.64.0.1/cgnat",
            "http://198.18.0.1/bench",
            "http://[::1]:3000/",
            "http://[fc00::1]/ula",
            "http://[fe80::1]/link-local",
            "http://[::ffff:127.0.0.1]/mapped",
        )
        for (url in blocked) {
            assertFalse("Expected URL to be blocked: $url", IsolatedWebViewReader.validatePublicWebUrlSyntax(url))
        }

        val allowed = listOf(
            "https://fgo.wiki/w/Main_Page",
            "https://game.bilibili.com/fgo/news/1",
            "http://8.8.8.8/test",
        )
        for (url in allowed) {
            assertTrue("Expected public URL to be allowed: $url", IsolatedWebViewReader.validatePublicWebUrlSyntax(url))
        }
    }

    @Test
    fun disallowedIpCheckCoversIpv4AndIpv6PrivateRanges() {
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("127.0.0.1")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("10.1.2.3")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("172.31.255.254")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("192.168.0.10")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("100.100.0.1")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("::1")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("fe80::1")))
        assertTrue(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("fd12:3456::1")))

        assertFalse(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("1.1.1.1")))
        assertFalse(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("93.184.216.34")))
        assertFalse(IsolatedWebViewReader.isDisallowedAddress(InetAddress.getByName("2606:4700:4700::1111")))
    }

    @Test
    fun payloadCookieParserRejectsUnsafeSyntaxAndBootstrapBuildsHostGuardedScript() {
        val parsedRaw = kotlinx.serialization.json.Json.parseToJsonElement(
            """[["_EDGE_S","mkt=zh-cn&ui=zh-cn"],["_EDGE_CD","m=zh-cn&u=zh-cn"],["bad;name","x"],["","y"],[1,2]]""",
        ) as? kotlinx.serialization.json.JsonArray
        val cookies = IsolatedWebViewReader.parsePayloadCookies(parsedRaw)
        assertEquals(2, cookies.size)
        assertEquals("_EDGE_S" to "mkt=zh-cn&ui=zh-cn", cookies[0])

        val script = IsolatedWebViewReader.buildCookieBootstrapScript(cookies, "bing.com")
        assertTrue(script.contains("document.cookie="))
        assertTrue(script.contains("endsWith('.'+d)"))
        assertTrue(script.contains("_EDGE_S"))
        assertTrue(script.contains("\"bing.com\""))
        // Unsafe domain / empty cookies produce no script.
        assertEquals("", IsolatedWebViewReader.buildCookieBootstrapScript(cookies, "evil.com';alert(1);//"))
        assertEquals("", IsolatedWebViewReader.buildCookieBootstrapScript(emptyList(), "bing.com"))
        assertEquals("", IsolatedWebViewReader.buildCookieBootstrapScript(cookies, null))
    }

    @Test
    fun bingWarmupNavigationSubmitsHomepageSearchFormWithPlainFallback() {
        val bingScript = IsolatedWebViewReader.buildWarmupNavigationScript(
            "https://cn.bing.com/search?q=FGO+%E6%91%A9%E6%A0%B9+%E6%8A%80%E8%83%BD&pq=x&cc=cn&setlang=zh-cn&mkt=zh-CN",
        )
        assertTrue(bingScript.contains("sb_form_q"))
        assertTrue(bingScript.contains("sb_form_go"))
        assertTrue(bingScript.contains("FGO 摩根 技能"))
        assertTrue(bingScript.contains("window.location.assign("))

        val baiduScript = IsolatedWebViewReader.buildWarmupNavigationScript(
            "https://www.baidu.com/s?wd=FGO&ie=utf-8",
        )
        assertTrue(baiduScript.startsWith("window.location.assign("))
        assertFalse(baiduScript.contains("sb_form_q"))

        // Non-search Bing URL (e.g. article) must fall back to plain navigation.
        val bingArticle = IsolatedWebViewReader.buildWarmupNavigationScript(
            "https://cn.bing.com/news/search?q=FGO",
        )
        assertFalse(bingArticle.contains("sb_form_q"))
    }

    @Test
    fun evaluateJavascriptPayloadParserHandlesObjectAndEncodedStringForms() {
        val directJson = """{"ok":true,"title":"公告","url":"https://fgo.wiki/w/test","html":"<p>ok</p>"}"""
        val parsedDirect = IsolatedWebViewReader.parseEvaluateJavascriptPayload(directJson)
        assertNotNull(parsedDirect)
        assertEquals(true, (parsedDirect!!["ok"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals("公告", (parsedDirect["title"] as? JsonPrimitive)?.contentOrNull)

        val doubleEncoded = "\"{\\\"ok\\\":true,\\\"title\\\":\\\"嵌套\\\",\\\"html\\\":\\\"<p>ok</p>\\\"}\""
        val parsedNested = IsolatedWebViewReader.parseEvaluateJavascriptPayload(doubleEncoded)
        assertNotNull(parsedNested)
        assertEquals(true, (parsedNested!!["ok"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals("嵌套", (parsedNested["title"] as? JsonPrimitive)?.contentOrNull)

        assertNull(IsolatedWebViewReader.parseEvaluateJavascriptPayload(null))
        assertNull(IsolatedWebViewReader.parseEvaluateJavascriptPayload("null"))
        assertNull(IsolatedWebViewReader.parseEvaluateJavascriptPayload("not-json"))
    }
}
